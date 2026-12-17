/**
 * Builds and wires the trading runtime. No logic lives here: every decision is
 * made by the object that owns it (see each module's header).
 *
 *   StrategyRuntimeCoordinator (market data + micro-burst signals)
 *     └─ MicroEntryExecutor.open ─ RiskEngine (admission, sizing)
 *                                └─ OrderExecutionService (durable entry + stop)
 *   SupervisionLoop ─ PositionSupervisor (protection, exits, adoption)
 *   SettlementReconciler (net PnL → loss ledger) · CloseAccounting · TradeNotifier
 *   BotRuntime (start/stop lifecycle, watchdog, snapshots)
 */
import type { Exchange } from '../exchange/Exchange';
import type { Logger } from '../observability/Logger';
import type { Notifier } from '../notifications/Notifier';
import type { StateStore } from '../persistence/StateStore';
import type { TradingSettings } from '../config/TradingSettings';
import type { DurableEntryCoordinator } from '../execution/DurableEntryCoordinator';
import type { DurableStopCoordinator } from '../execution/DurableStopCoordinator';
import type { DurableCloseCoordinator } from '../execution/DurableCloseCoordinator';
import type { MicroBurstNetLossLedger } from '../persistence/MicroBurstNetLossLedger';
import type { StrategyLossStateRegistry } from '../persistence/StrategyLossStateRegistry';
import type { ClosedTradeOutcome } from '../risk/ConsecutiveLossTracker';
import type { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';
import type { BotState, Side } from '../shared/types';
import type { RuntimePaths } from '../config/paths';
import path from 'node:path';
import { DEFAULT_IMMEDIATE_TRIGGER_BUFFER_PCT } from '../config/TradingSettings';
import { KeyedMutex } from '../shared/KeyedMutex';
import { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import { TradeProvenance } from '../persistence/TradeProvenance';
import { TradeHistoryLogger, tradeHistoryDir } from '../persistence/TradeHistoryLogger';
import { readStrategyClosedTradeOutcomes } from '../persistence/ClosedTradeHistoryReader';
import { EntryGateDiagnostics } from '../observability/EntryGateDiagnostics';
import { StrategyHistoryService } from '../observability/StrategyHistoryService';
import { JsonlDecisionEvidenceSink } from '../observability/JsonlDecisionEvidenceSink';
import { JsonlMarketSnapshotSink } from '../observability/JsonlMarketSnapshotSink';
import { JsonlStrategyTelemetrySink } from '../observability/JsonlStrategyTelemetrySink';
import { DecisionBlackBoxPolicy } from '../observability/DecisionBlackBoxPolicy';
import { JsonlRetentionSweeper } from '../observability/JsonlRetentionSweeper';
import type { DecisionBlackBoxSettings } from '../config/views';
import { StrategyTelemetryBus } from '../observability/StrategyTelemetryBus';
import { DecisionEvidenceTelemetrySink } from '../observability/DecisionEvidenceTelemetrySink';
import { TelemetryStrategyExecutionPort } from '../observability/TelemetryStrategyExecutionPort';
import { TradeNotifier } from '../notifications/TradeNotifier';
import { RiskEngine } from '../risk/RiskEngine';
import { StrategyRiskSessionService } from '../risk/StrategyRiskSessionService';
import { OrderExecutionService } from '../execution/OrderExecutionService';
import { MicroEntryExecutor } from '../execution/MicroEntryExecutor';
import {
  InMemorySymbolEntryBlocks,
  migrateLegacySymbolBlocks,
  type SymbolEntryBlocks,
} from '../risk/SymbolEntryBlocks';
import {
  CloseAccounting,
  calculateRoe,
  entryMargin,
  pnlFromRoe,
  verifiedCloseTrigger,
} from '../positions/CloseAccounting';
import { createMicroPositionActions } from '../positions/MicroPositionActions';
import { MicroEntryRecoveryService } from '../positions/MicroEntryRecoveryService';
import { MicroHistoricalCloseService } from '../positions/MicroHistoricalCloseService';
import { PositionProtectionService } from '../positions/PositionProtectionService';
import { PositionRecoveryService } from '../positions/PositionRecoveryService';
import { PositionSupervisor } from '../positions/PositionSupervisor';
import { SettlementReconciler } from '../positions/SettlementReconciler';
import { StrategyPositionLifecycleCore } from '../positions/StrategyPositionLifecycleCore';
import {
  isLegacyBotOwnedState,
  isVerifiedBotOwnedState,
  isVerifiedBotPosition,
} from '../positions/PositionOwnership';
import { formatRoe } from '../notifications/ExitMessageFormatter';
import { PositionManagerRouter } from '../strategies/PositionManagerRouter';
import { StrategyRouter } from '../strategies/StrategyRouter';
import { MicroBurstPositionManager } from '../strategies/micro-burst/application/MicroBurstPositionManager';
import { MicroBurstExitObservation } from '../strategies/micro-burst/application/MicroBurstExitObservation';
import { sizeMicroBurstLiveEntry } from '../strategies/micro-burst/application/MicroBurstLiveSizing';
import {
  MicroBurstStrategy,
  type MicroBurstStrategyContext,
} from '../strategies/micro-burst/domain/MicroBurstStrategy';
import { createMicroBurstIdentity } from '../strategies/micro-burst/domain/MicroBurstIdentity';
import { createMicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import { BotRuntime, LIQUIDITY_STRESS_FRESHNESS_WINDOW_MS } from '../runtime/BotRuntime';
import { RuntimeTasks } from '../runtime/RuntimeTasks';
import type { PortfolioStrategyRuntime } from '../runtime/DailyPortfolioScheduler';
import { SupervisionLoop } from '../runtime/SupervisionLoop';
import { StrategyRuntimeCoordinator } from '../runtime/StrategyRuntimeCoordinator';
import { reportStartup, type StartupStatus } from '../runtime/StartupReport';

export interface TradingRuntimeDeps {
  exchange: Exchange;
  logger: Logger;
  state: StateStore;
  notifier: Notifier;
  settings: TradingSettings;
  entryCoordinator: DurableEntryCoordinator;
  stopCoordinator: DurableStopCoordinator;
  closeCoordinator: DurableCloseCoordinator;
  historyLogger?: TradeHistoryLogger;
  closedTradeOutcomeReader?: () => Promise<ClosedTradeOutcome[]>;
  strategyLossStateRegistry?: StrategyLossStateRegistry;
  microNetLossLedger?: MicroBurstNetLossLedger;
  microBurstProspectiveExit?: MicroBurstProspectiveExitEventBus;
  /** Daily portfolio strategies (trend-ensemble shadow), started/stopped by `BotRuntime`. */
  portfolioStrategies?: readonly PortfolioStrategyRuntime[];
}

export interface TradingRuntimeConfig {
  symbols: string[];
  /** Absolute data/log roots (`runtime.data_dir`, `logging.dir`). */
  paths: RuntimePaths;
  /** `market_data.snapshot_resync_spacing_ms`. */
  snapshotResyncSpacingMs?: number;
  /** `market_data.book_max_levels_per_side`. */
  bookMaxLevelsPerSide?: number;
  tickIntervalMs: number;
  adoptionScanIntervalMs: number;
  supervisionConcurrency: number;
  tradingMode?: string;
  /** `observability.decision_blackbox`; absent = persist every decision (legacy/tests). */
  decisionBlackBox?: DecisionBlackBoxSettings;
  /** `telegram.notifications.startup` (default true): startup notice on the alerts channel. */
  startupNotice?: boolean;
  /** Builds the startup notice (config, version, strategies + the runtime's account view). */
  formatStartupNotice?: (status: StartupStatus) => string;
}

export type TradingRuntime = ReturnType<typeof composeTradingRuntime>;

export function composeTradingRuntime(deps: TradingRuntimeDeps, config: TradingRuntimeConfig) {
  const { exchange, logger, settings } = deps;
  const tradingMode = config.tradingMode || 'MICRO_LIVE';
  const micro = settings.getMicroBurstConfig();
  const states = new SymbolStateRegistry(deps.state);
  const tasks = new RuntimeTasks();
  const locks = new KeyedMutex();
  const provenance = settings.getMicroBurstProvenance();
  // Traceability only (commit + config hash); live trading is governed by `bot.mode`.
  const microBurstIdentity = createMicroBurstIdentity(
    provenance.codeCommitSha,
    provenance.configHash,
  );
  deps.microBurstProspectiveExit?.setEnabled(micro.prospectiveValidation?.enabled === true);

  // ── observability ──────────────────────────────────────────────────────────
  const { dataDir, logsDir } = config.paths;
  const telemetryPath = path.join(dataDir, 'strategy-telemetry/events-v2.jsonl');
  const decisionsPath = path.join(
    dataDir,
    'strategy-blackbox/strategy-decisions/decisions-v2.jsonl',
  );
  const snapshotsPath = path.join(dataDir, 'strategy-blackbox/market-snapshots/snapshots-v2.jsonl');
  const telemetrySink = new JsonlStrategyTelemetrySink(telemetryPath);
  const telemetry = new StrategyTelemetryBus([telemetrySink]);
  const decisionSink = new JsonlDecisionEvidenceSink(decisionsPath);
  const snapshotSink = new JsonlMarketSnapshotSink(snapshotsPath);
  const blackBoxSettings = config.decisionBlackBox;
  const decisionBlackBoxPolicy = blackBoxSettings
    ? new DecisionBlackBoxPolicy(blackBoxSettings, { now: () => Date.now(), logger })
    : undefined;
  // Disk budget for every rotating observational sink (the active files are never deleted).
  const blackBoxRetention = blackBoxSettings
    ? new JsonlRetentionSweeper({
        activeFiles: [decisionsPath, decisionSink.timingPath, snapshotsPath, telemetryPath],
        retentionDays: blackBoxSettings.retentionDays,
        maxTotalBytes: blackBoxSettings.maxTotalBytes,
        logger,
      })
    : undefined;
  const admissionDiagnostics = new EntryGateDiagnostics(logger, 'MICRO_BURST', () => Date.now());
  const exitObservation = new MicroBurstExitObservation({
    append: (record) =>
      logger.info('micro_burst_exit_decision', {
        ...record,
        decisionAction: record.decision.action,
        decisionReason: record.decision.reason,
        decisionDiagnostics: record.decision.diagnostics,
        exitContextSummary: record.context
          ? {
              currentPrice: record.context.currentPrice,
              entryPrice: record.context.entryPrice,
              priceReturn: record.context.priceReturn,
              unrealizedRoe: record.context.unrealizedRoe,
              timeInTradeMs: record.context.timeInTradeMs,
              peakPrice: record.context.peakPrice,
              troughPrice: record.context.troughPrice,
              structuralInvalidationPrice: record.context.structuralInvalidationPrice,
              destinationPrice: record.context.destinationPrice,
            }
          : null,
      }),
  });
  const notifier = new TradeNotifier({ notifier: deps.notifier, logger, admissionDiagnostics });

  // ── risk + history ─────────────────────────────────────────────────────────
  const readClosedOutcomes = async () =>
    deps.closedTradeOutcomeReader?.() ??
    readStrategyClosedTradeOutcomes(tradeHistoryDir(logsDir), tradingMode);
  const riskSession = new StrategyRiskSessionService({
    state: deps.state,
    logger,
    getTradingMode: () => tradingMode,
    readClosedOutcomes,
    now: () => Date.now(),
  });
  const historyLogger =
    deps.historyLogger ?? new TradeHistoryLogger({ logger, baseDir: tradeHistoryDir(logsDir) });
  const tradeProvenance = new TradeProvenance(states, microBurstIdentity);
  const history = new StrategyHistoryService({
    logger,
    historyLogger,
    tradingMode: () => tradingMode,
    strategyIdentity: (strategy) => tradeProvenance.identityFor(strategy),
    strategyForSymbol: (symbol, tradeId) => tradeProvenance.strategyForSymbol(symbol, tradeId),
    tradesToday: () => riskSession.snapshot().tradesToday,
    consecutiveLosses: () => riskSession.snapshot().consecutiveLosses,
  });
  const logTradeEvent = (symbol: string, event: string, input = {}) =>
    history.logTradeEvent(symbol, event, input);

  // ── positions ──────────────────────────────────────────────────────────────
  const protection = new PositionProtectionService({
    stopCoordinator: deps.stopCoordinator,
    closeCoordinator: deps.closeCoordinator,
    exchange,
    logger,
    getProtectionConfig: () => settings.getProtectionConfig(),
    getImmediateTriggerBufferPct: () => DEFAULT_IMMEDIATE_TRIGGER_BUFFER_PCT,
    logTradeEvent,
  });
  const settlement = new SettlementReconciler({
    ledger: () => deps.microNetLossLedger,
    exchange,
    states,
    symbols: config.symbols,
    tasks,
    logger,
    publishClosed: (tradeId, closedAtMs) =>
      deps.microBurstProspectiveExit?.publishRealPositionClosed(tradeId, closedAtMs),
    alert: (title, body) => deps.notifier.sendAlert(title, body),
    // Exact net PnL feeds the trade history (daily loss stop, cooldown) and the exit message.
    recordVerifiedClose: ({ symbol, state, identity, netPnlUsdt, exitPrice }) =>
      closeAccounting.recordExit(
        symbol,
        identity.side,
        state.lastExitReason ?? 'MICRO_EXIT',
        state,
        {
          pnl: netPnlUsdt,
          exitPrice,
          closedAtMs: identity.closedAtMs,
          trigger: verifiedCloseTrigger(state, identity),
          settlementVerified: true,
        },
      ),
  });
  const closeAccounting = new CloseAccounting({
    exchange,
    logger,
    historyLogger,
    history,
    riskSession,
    lossStates: deps.strategyLossStateRegistry,
    provenance: tradeProvenance,
    notifier,
    tradingMode: () => tradingMode,
    defaultLeverage: () => settings.getProtectionConfig().leverage,
    bracketPrice: (side, entry, roe, leverage, type) =>
      protection.bracketPrice(side, entry, roe, leverage, type),
  });

  // ── strategy runtime + entries ─────────────────────────────────────────────
  const risk = new RiskEngine({
    limits: () => settings.getRiskConfig(),
    session: riskSession,
    netLoss: () => {
      const ledger = deps.microNetLossLedger;
      if (!ledger) return undefined;
      const snapshot = ledger.snapshot();
      return {
        consecutiveLosses: snapshot.consecutiveLosses,
        blockedReason: settlement.blockedReason(),
      };
    },
    readClosedOutcomes,
    readLiquidity: (symbol, now) =>
      strategyRuntime.readLiquidityStatus(symbol, now, LIQUIDITY_STRESS_FRESHNESS_WINDOW_MS),
    openPositionSymbols: () => [
      ...new Set([
        ...states.openSymbols(),
        ...config.symbols.filter((symbol) => states.forSymbol(symbol).get().mode !== 'IDLE'),
      ]),
    ],
  });
  const microBurstRouter = new StrategyRouter<MicroBurstStrategyContext>();
  microBurstRouter.register(
    new MicroBurstStrategy(
      microBurstIdentity,
      micro.enabled && micro.mode === 'LIVE'
        ? 'LIVE'
        : micro.enabled && micro.mode === 'SHADOW'
          ? 'SHADOW'
          : 'OFF',
      micro.contextualRisk &&
      microBurstIdentity.strategyVersion === 'MICRO' &&
      /^sha256:[a-f0-9]{64}$/.test(microBurstIdentity.configHash ?? '') &&
      /^[a-f0-9]{40}$/.test(microBurstIdentity.codeCommitSha)
        ? createMicroBurstTradePolicy(microBurstIdentity, micro.contextualRisk, micro.exitPolicy)
            .config
        : micro.exitPolicy,
    ),
  );
  let entries!: MicroEntryExecutor;
  const strategyRuntime = new StrategyRuntimeCoordinator({
    exchange,
    logger,
    clock: { now: () => Date.now() },
    dataDir,
    logsDir,
    snapshotResyncSpacingMs: config.snapshotResyncSpacingMs,
    bookMaxLevelsPerSide: config.bookMaxLevelsPerSide,
    microBurstStrategyRouter: microBurstRouter,
    decisionSink: new DecisionEvidenceTelemetrySink(decisionSink, telemetry),
    marketSnapshotSink: snapshotSink,
    decisionBlackBoxPolicy,
    microBurstLiveTrading: { open: (request) => entries.open(request) },
    microBurstProspectiveExit: deps.microBurstProspectiveExit
      ? { source: deps.microBurstProspectiveExit, bus: deps.microBurstProspectiveExit }
      : undefined,
  });
  const execution = new TelemetryStrategyExecutionPort(
    new OrderExecutionService(exchange, logger, {
      sizeEntry: (intent, filters) =>
        sizeMicroBurstLiveEntry(exchange, intent, filters, () =>
          strategyRuntime.readMicroBurstExecutionBook(intent.symbol),
        ),
      entryCoordinator: deps.entryCoordinator,
      stopCoordinator: deps.stopCoordinator,
      captureProtectionIdentity: (intent) => {
        const store = states.forSymbol(intent.symbol);
        const previous = store.get();
        return () => {
          const current = store.get();
          return (
            current.lastTradeId === previous.lastTradeId &&
            current.lastOrderId === previous.lastOrderId &&
            current.lastSide === previous.lastSide &&
            current.mode === previous.mode &&
            current.positionOwner === previous.positionOwner &&
            current.lastStrategy === previous.lastStrategy
          );
        };
      },
      isEntryCurrent: (intent, quantity) => entries.isEntryCurrent(intent, quantity),
      confirmationAttempts: settings.execution.confirmationAttempts,
      confirmationDelaysMs: [...settings.execution.confirmationDelaysMs],
      unprotectedCheckIntervalMs: settings.execution.unprotectedCheckIntervalMs,
      maxUnprotectedMs: settings.execution.maxUnprotectedMs,
      isMarketOpenAmbiguous: (symbol) =>
        states.forSymbol(symbol).get().marketOpenAmbiguous === true,
      markMarketOpenAmbiguous: (symbol, clientOrderId) =>
        states
          .forSymbol(symbol)
          .set({ marketOpenAmbiguous: true, marketOpenClientOrderId: clientOrderId }),
      clearMarketOpenAmbiguity: (symbol) =>
        states
          .forSymbol(symbol)
          .set({ marketOpenAmbiguous: false, marketOpenClientOrderId: undefined }),
    }),
    telemetry,
  );
  // Per-symbol stop-failure blocks live in the ledger so risk:reset and /reset_risk share them.
  const symbolBlocks: SymbolEntryBlocks =
    deps.microNetLossLedger ?? new InMemorySymbolEntryBlocks();
  migrateLegacySymbolBlocks(config.symbols, states, symbolBlocks, logger);
  entries = new MicroEntryExecutor({
    settings,
    identity: microBurstIdentity,
    exchange,
    logger,
    coordinators: {
      entry: deps.entryCoordinator,
      stop: deps.stopCoordinator,
      close: deps.closeCoordinator,
    },
    execute: (intent) => execution.execute(intent),
    market: strategyRuntime,
    risk,
    settlement,
    states,
    tasks,
    locks,
    notifier,
    admissionDiagnostics,
    historyLogger,
    riskSession,
    prospective: deps.microBurstProspectiveExit,
    closeUnprotected: (symbol, store) =>
      deps.closeCoordinator.closeManaged(symbol, store, protection),
    blockSymbolAfterStopFailureMs: settings.execution.blockSymbolAfterStopFailureMs,
    symbolBlocks,
  });

  // ── supervision ────────────────────────────────────────────────────────────
  const positionRecovery = new PositionRecoveryService({
    exchange,
    logger,
    notifier: deps.notifier,
    globalState: deps.state,
    configSymbols: config.symbols,
    getLiveSymbols: () => settings.getUniverseSymbols(config.symbols),
    stateForSymbol: (symbol) => states.forSymbol(symbol),
    isEntryRecoveryPending: (symbol) =>
      entries.isEntryInFlight(symbol) || Boolean(deps.entryCoordinator.blockedReason()),
    // Metrics exclusion does not revoke verified position ownership.
    isVerifiedBotOwnedState: isVerifiedBotPosition,
    isLegacyBotOwnedState,
    requireBrackets: () => settings.getRiskConfig().requireBrackets,
    ensureBrackets: (symbol, side, entryPrice, leverage, position, state, overrides) =>
      protection.ensureBrackets(symbol, side, entryPrice, leverage, position, state, overrides),
  });
  const lifecycle = new StrategyPositionLifecycleCore({
    exchange,
    logger,
    notifier: deps.notifier,
    defaultLeverage: () => settings.getProtectionConfig().leverage,
    // External and legacy positions always keep brackets; micro owns its own stop policy.
    requireBrackets: () => true,
    getProtectionConfig: () => settings.getProtectionConfig(),
    getGuardianConfig: (_symbol, protectionConfig) => settings.getGuardianConfig(protectionConfig),
    isVerifiedBotOwnedState,
    isLegacyBotOwnedState,
    consecutiveLosses: () => riskSession.snapshot().consecutiveLosses,
    calculateRoe,
    entryMargin,
    pnlFromRoe,
    roundPrice: (price, filters) => protection.roundPrice(price, filters),
    isBetterStop: (side, next, previous) => protection.isBetterStop(side, next, previous),
    formatRoe,
    notifyExit: (symbol, side, reason, state, exit) =>
      closeAccounting.recordExit(symbol, side, reason, state, exit),
    logTradeEvent: async (strategyId, symbol, event, input) => {
      await logTradeEvent(symbol, event, input);
      if (strategyId === 'EXTERNAL') return;
      const state = states.forSymbol(symbol).get();
      const upper = event.toUpperCase();
      const eventType =
        upper.includes('EXIT') || upper.includes('CLOSED')
          ? 'EXIT'
          : ['GUARD', 'STOP', 'TRAIL', 'BREAK_EVEN', 'PROTECT'].some((k) => upper.includes(k))
            ? 'GUARD_RESULT'
            : 'POSITION_EVENT';
      await telemetry.publish({
        eventType,
        strategyId,
        symbol,
        occurredAtMs: Date.now(),
        tradeId: input?.tradeId ?? state.lastTradeId,
        side: state.lastSide as Side | undefined,
        status: event,
        reason: input?.reason,
        details: { ...input, lifecycleEvent: event },
      });
    },
    safeMoveCloseStop: (input) => protection.moveCloseStop(input),
    ensureBrackets: (symbol, side, entryPrice, leverage, position, state, overrides) =>
      protection.ensureBrackets(symbol, side, entryPrice, leverage, position, state, overrides),
    replaceBracketsForNewEntryPrice: (symbol, side, entryPrice, leverage, position, state) =>
      protection.replaceBracketsForNewEntryPrice(
        symbol,
        side,
        entryPrice,
        leverage,
        position,
        state,
      ),
    reconcilePositionSize: (input) => protection.reconcilePositionSize(input),
  });
  const positionRouter = new PositionManagerRouter<{
    symbol: string;
    botState: BotState;
    symbolState: StateStore;
  }>();
  positionRouter.register(
    new MicroBurstPositionManager(
      lifecycle,
      micro.exitPolicy,
      createMicroPositionActions({
        exchange,
        close: deps.closeCoordinator,
        stop: deps.stopCoordinator,
        protection,
        prospective: deps.microBurstProspectiveExit,
      }),
      undefined,
      exitObservation,
    ),
  );
  const supervisor = new PositionSupervisor({
    exchange,
    logger,
    settings,
    microBurstIdentity,
    states,
    close: deps.closeCoordinator,
    protection,
    lifecycle,
    router: positionRouter,
    market: strategyRuntime,
    recovery: positionRecovery,
    notifier,
    prospective: deps.microBurstProspectiveExit,
  });
  registerEntryPositionRecovery(deps, { exchange, states, protection, tasks, locks, logger });

  let runtime!: BotRuntime;
  const loop = new SupervisionLoop({
    symbols: () => config.symbols,
    dueSymbols: () => [
      ...new Set([
        ...states.openSymbols(),
        ...config.symbols.filter((symbol) => states.forSymbol(symbol).get().mode !== 'IDLE'),
      ]),
    ],
    supervise: (symbol) => supervisor.supervise(symbol),
    adopt: (symbol) => supervisor.adopt(symbol),
    locks,
    tasks,
    logger,
    tickIntervalMs: config.tickIntervalMs,
    adoptionScanIntervalMs: config.adoptionScanIntervalMs,
    concurrency: config.supervisionConcurrency,
    onTick: () => {
      riskSession.checkDailyReset();
      runtime.recordLoopTick();
    },
  });
  // A stop fill / position close seen on the user-data stream is supervised at once.
  exchange.onAccountEvent?.((event) => {
    if (event.kind === 'POSITION_CLOSED' || event.kind === 'PROTECTIVE_FILL') {
      const order = (event as { order?: Record<string, unknown> }).order;
      logger.info('account_event_supervision_requested', {
        symbol: event.symbol,
        kind: event.kind,
        // Lets ops:testnet:report tell a stop trigger from the bot's own market close.
        ...(order
          ? {
              source: order.source,
              conditional: order.conditional === true,
              clientOrderId: order.clientOrderId,
              orderType: order.orderType,
              status: order.status,
            }
          : {}),
      });
      loop.requestSupervision(event.symbol);
    }
  });
  runtime = new BotRuntime({
    exchange,
    logger,
    settings,
    portfolioStrategies: deps.portfolioStrategies,
    symbols: config.symbols,
    tradingMode,
    coordinators: {
      entry: deps.entryCoordinator,
      stop: deps.stopCoordinator,
      close: deps.closeCoordinator,
    },
    ledger: deps.microNetLossLedger,
    states,
    tasks,
    loop,
    settlement,
    strategyRuntime,
    protection,
    recovery: positionRecovery,
    riskSession,
    heartbeat: () => admissionDiagnostics.heartbeat(),
    reportStartup: (input) =>
      reportStartup(
        {
          exchange,
          logger,
          notifier: deps.notifier,
          settings,
          states,
          history,
          tradingMode,
          startupNotice: config.startupNotice ?? true,
          formatNotice: config.formatStartupNotice,
        },
        input,
      ),
    sinks: {
      decisions: decisionSink,
      snapshots: snapshotSink,
      telemetry: telemetrySink,
      telemetryBus: telemetry,
      exitObservation,
    },
    retention: blackBoxRetention && {
      start: () => blackBoxRetention.start(blackBoxSettings!.retentionCheckIntervalMs),
      stop: () => blackBoxRetention.stop(),
    },
  });

  /** Lifts the per-symbol entry blocks set after protective-stop failures (operator reset). */
  const clearSymbolEntryBlocks = (actor: string, reason: string): string[] => {
    const cleared = symbolBlocks.clearSymbolBlocks({ reason, actor, nowMs: Date.now() });
    if (cleared.length)
      logger.warn('symbol_entry_blocks_cleared', { symbols: cleared, actor, reason });
    return cleared;
  };

  return {
    runtime,
    entries,
    closeCoordinator: deps.closeCoordinator,
    clearSymbolEntryBlocks,
    supervisor,
    settlement,
    risk,
    loop,
    states,
    tasks,
    locks,
    protection,
    strategyRuntime,
    closeAccounting,
    notifier,
    riskSession,
  };
}

/**
 * Periodic durable-entry recovery: reconstructs ownership of an entry whose
 * order reached the exchange but whose process died before persisting it. Runs
 * only while the symbol is not being entered or supervised.
 */
function registerEntryPositionRecovery(
  deps: TradingRuntimeDeps,
  parts: {
    exchange: Exchange;
    states: SymbolStateRegistry;
    protection: PositionProtectionService;
    tasks: RuntimeTasks;
    locks: KeyedMutex;
    logger: Logger;
  },
): void {
  const { exchange, states, protection, tasks, locks, logger } = parts;
  const entryRecovery = new MicroEntryRecoveryService({
    exchange,
    stateForSymbol: (symbol) => states.forSymbol(symbol),
    protection,
  });
  const historicalClose = deps.microNetLossLedger
    ? new MicroHistoricalCloseService({
        exchange,
        ledger: deps.microNetLossLedger,
        stops: deps.stopCoordinator,
        stopping: () => tasks.stopping,
      })
    : undefined;
  deps.entryCoordinator.registerPositionRecovery(async (request, order) => {
    if (tasks.stopping) return;
    const symbol = request.intent.symbol;
    const release = locks.tryAcquire(symbol);
    if (!release) return;
    return tasks.track(async () => {
      try {
        const closed = await historicalClose?.recover(request, order, states.forSymbol(symbol));
        if (closed) {
          logger.info('micro_historical_close_verified', {
            symbol: closed.identity.symbol,
            closedAtMs: closed.identity.closedAtMs,
            protection: 'RETIRED_AFTER_CONFIRMED_FLAT',
          });
          return closed;
        }
        // A durable historical-close marker must never reconstruct a ghost position.
        if (
          states.forSymbol(symbol).get().microHistoricalClose?.identity.tradeId ===
          request.parentTradeId
        )
          return;
        const result = await entryRecovery.recover(request, order);
        const context = { symbol, tradeId: request.parentTradeId, ...result };
        // A trade the live path already projected is the normal case: debug, not info.
        if (result.reason === 'RECOVERY_ALREADY_PROJECTED')
          logger.debug('entry_position_recovery', context);
        else logger.info('entry_position_recovery', context);
      } finally {
        release();
      }
    });
  });
}
