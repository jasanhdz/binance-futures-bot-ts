import { performance } from 'node:perf_hooks';
import { isMicroBurstPolicy, isMicroBurstStrategy } from '../../core/strategy/MicroBurstLegacy';
import { EntryGateDiagnostics } from '../diagnostics/EntryGateDiagnostics';
import { Exchange, PositionInfo, USDTAccountSnapshot } from '../ports/Exchange';
import { Logger } from '../ports/Logger';
import { StateStore } from '../ports/StateStore';
import { Notifier } from '../ports/Notifier';
import { BotState, Side } from '../../core/types';
import { readStartupIdentity } from '../runtime/StartupIdentity';
import { NinjaConfigManager } from '../../infra/config/ConfigLoader';
import { LIQUIDITY_STRESS_INPUT_VERSION } from './LiquidityVoidDetector';
import { CONFIG } from '../../infra/config/environment';
import {
  HistoryStrategy,
  TradeHistoryLogger,
  generateStrategyTradeId,
  getPortfolioSessionId,
} from '../../infra/logging/TradeHistoryLogger';
import {
  describeExit,
  formatRoe,
  formatSignedUsd,
} from '../telegram/presentation/ExitMessageFormatter';
import { PositionMessageInput, formatStartupMessage } from '../messages/StatusMessageFormatter';
import type { ClosedTradeOutcome } from '../../domain/services/ConsecutiveLossTracker';
import { readStrategyClosedTradeOutcomes } from '../../infra/logging/ClosedTradeHistoryReader';
import { VERIFIED_BOT_TRADE_OWNERSHIP } from '../../infra/logging/TradeOwnership';
import type { StrategyLossStateRegistry } from '../../infra/state/StrategyLossStateRegistry';
import { PositionManagerRouter } from '../../core/strategy/PositionManagerRouter';
import { MicroBurstPositionManager } from '../../strategies/micro-burst/application/MicroBurstPositionManager';
import { MicroBurstExitObservation } from '../../strategies/micro-burst/application/MicroBurstExitObservation';
import { priceDistanceToBps } from '../../strategies/micro-burst/domain/MicroBurstUnits';
import { StrategyIdentity } from '../../core/strategy/StrategyIdentity';
import { evaluateSharedEntrySafety } from '../../core/risk/SharedEntrySafetyGate';
import {
  isRetiredPositionOwner,
  isRetiredStrategyTradeId,
  resolveStrategyOwnership,
} from '../../core/strategy/StrategyPositionOwnership';
import { SharedStrategyExecutionService } from '../execution/SharedStrategyExecutionService';
import type { DurableEntryCoordinator } from '../execution/DurableEntryCoordinator';
import type { DurableStopCoordinator } from '../execution/DurableStopCoordinator';
import { RuntimeShutdown, RuntimeShutdownError } from '../runtime/RuntimeShutdown';
import { MicroEntryRecoveryService } from '../position/MicroEntryRecoveryService';
import { MicroHistoricalCloseService } from '../position/MicroHistoricalCloseService';
import { StrategyRouter } from '../../core/strategy/StrategyRouter';
import {
  MicroBurstStrategy,
  MicroBurstStrategyContext,
} from '../../strategies/micro-burst/domain/MicroBurstStrategy';
import {
  createMicroBurstIdentity,
  MICRO_BURST_LIVE_AUTHORITY_ENABLED,
  hasMicroBurstLiveAuthority,
} from '../../strategies/micro-burst/domain/MicroBurstIdentity';
import type { MicroBurstRuntimeReadiness } from '../../strategies/micro-burst/application/MicroBurstRuntime';
import type { MicroBurstLiveEntryRequest } from '../../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import { createMicroBurstExecutionIntent } from '../../strategies/micro-burst/domain/MicroBurstExecutionIntentFactory';
import { isMicroBurstShadowMode } from '../../strategies/micro-burst/application/MicroBurstConfigLoader';
import { externalLifecyclePolicy } from '../../core/strategy/StrategyLifecyclePolicy';
import { StrategyPositionLifecycleCore } from '../position/StrategyPositionLifecycleCore';
import { PositionRecoveryService } from '../position/PositionRecoveryService';
import { PositionProtectionService } from '../position/PositionProtectionService';
import {
  DEFAULT_IMMEDIATE_TRIGGER_BUFFER_PCT,
  TradingRuntimeConfigService,
} from '../config/TradingRuntimeConfigService';
import {
  StrategyHistoryService,
  type HistoryAccountSnapshotInput,
  type HistoryProvenance,
  type HistoryTradeEventInput,
} from '../logging/StrategyHistoryService';
import { JsonlDecisionEvidenceSink } from '../../infra/logging/JsonlDecisionEvidenceSink';
import { JsonlMarketSnapshotSink } from '../../infra/logging/JsonlMarketSnapshotSink';
import { JsonlStrategyTelemetrySink } from '../../infra/logging/JsonlStrategyTelemetrySink';
import { StrategyTelemetryBus } from '../../core/telemetry/StrategyTelemetryBus';
import { DecisionEvidenceTelemetrySink } from '../../core/telemetry/DecisionEvidenceTelemetrySink';
import { TelemetryStrategyExecutionPort } from '../../core/telemetry/TelemetryStrategyExecutionPort';
import type { StrategyExecutionPort } from '../../core/strategy/StrategyExecution';
import { StrategyRuntimeCoordinator } from '../runtime/StrategyRuntimeCoordinator';
import { StrategyRiskSessionService } from '../risk/StrategyRiskSessionService';
import {
  SharedEntryReservation,
  SharedEntryReservationResult,
} from '../../core/risk/SharedEntryReservation';

import type { MicroBurstNetLossLedger } from '../../infra/state/MicroBurstNetLossLedger';
import { isMicroBurstTradePolicy } from '../../strategies/micro-burst/domain/MicroBurstTradePolicy';
import { createMicroBurstTradePolicy } from '../../strategies/micro-burst/domain/MicroBurstTradePolicy';
import { sizeMicroBurstLiveEntry } from '../../strategies/micro-burst/application/MicroBurstLiveSizing';
import { microBurstExecutableExitEconomics } from '../../strategies/micro-burst/domain/MicroBurstExecutableExitEconomics';
import { readMicroBurstNextObstacle } from '../../strategies/micro-burst/application/MicroBurstLiveExitEvidence';
import { validMicroBurstSettlementIdentity } from '../../strategies/micro-burst/domain/MicroBurstSettlement';
import type { MicroBurstProspectiveExitEventBus } from '../../strategies/micro-burst/research/MicroBurstProspectiveExitEventBus';
import type {
  ProspectiveExitIdentity,
  ProspectiveExitObservation,
  ProspectiveRealFill,
} from '../../strategies/micro-burst/research/MicroBurstProspectiveExitObserver';
import type { StrategyExecutionResult } from '../../core/strategy/StrategyExecution';
import type { MicroBurstExitContext } from '../../strategies/micro-burst/domain/MicroBurstTypes';
import type { MicroBurstExitMarketSnapshot } from '../../strategies/micro-burst/application/MicroBurstRuntimeTypes';

const LIQUIDITY_STRESS_FRESHNESS_WINDOW_MS = 30_000;

export interface TradingServiceDeps {
  exchange: Exchange;
  logger: Logger;
  state: StateStore;
  notifier: Notifier;
  configManager: NinjaConfigManager;
  historyLogger?: TradeHistoryLogger;
  closedTradeOutcomeReader?: () => Promise<ClosedTradeOutcome[]>;
  strategyLossStateRegistry?: StrategyLossStateRegistry;
  /** Production supplies this via StrategyComposition; direct unit fixtures may omit it. */
  entryCoordinator?: DurableEntryCoordinator;
  stopCoordinator?: DurableStopCoordinator;
  closeCoordinator?: import('../execution/DurableCloseCoordinator').DurableCloseCoordinator;
  microNetLossLedger?: MicroBurstNetLossLedger;
  microBurstProspectiveExit?: MicroBurstProspectiveExitEventBus;
}

export interface TradingServiceConfig {
  symbols: string[];
  tickIntervalMs: number;
  maxTradesPerDay: number;
  tradingMode?: string;
}

export interface RuntimeSnapshot {
  tradingMode: string;
  isRunning: boolean;
  tradesToday: number;
  consecutiveLosses: number;
  dailyStartBalance: number | null;
  dailyPnlPct?: number;
  lastTradeDayReset: number;
  liquidityStressBySymbol: Record<string, number>;
  liquidityStressStatusBySymbol: Record<string, 'NO_DATA' | 'FRESH' | 'STALE'>;
  liquidityStressAgeMsBySymbol: Record<string, number | undefined>;
  liquidityStressInputVersionBySymbol: Record<string, typeof LIQUIDITY_STRESS_INPUT_VERSION>;
  microBurstReadiness: MicroBurstRuntimeReadiness | null;
  microBurst: { enabled: boolean; mode: string };
  entryMutationBlockedReason?: string;
  entryPreparationTiming?: ReturnType<DurableEntryCoordinator['getTimingHealth']>;
  stopMutationBlockedReason?: string;
  closeMutationBlockedReason?: string;
}

export interface TradingRuntimeProgress {
  readonly pid: number;
  readonly startedAtMs: number;
  readonly status: 'CONSTRUCTED' | 'STARTING' | 'RUNNING' | 'STOPPING' | 'FAILED';
  readonly startupPhase: string;
  readonly startupPhaseAtMs: number;
  readonly startupError?: string;
  readonly loopStartedAtMs?: number;
  readonly lastLoopTickAtMs?: number;
  readonly lastLoopCompletedAtMs?: number;
  readonly loopTicks: number;
}

export class TradingService {
  private isRunning = false;
  private acceptingEntries = true;
  private runtimeStopping = false;
  private activeRuntimeTasks = new Set<Promise<unknown>>();
  private lastErrorTime: Record<string, number> = {};
  private lastAlivePulseMs = Date.now();
  private deadlockShutdownStarted = false;
  private hardWatchdogTimer: NodeJS.Timeout | null = null;
  private runtimeProgress: TradingRuntimeProgress = {
    pid: process.pid,
    startedAtMs: Date.now(),
    status: 'CONSTRUCTED',
    startupPhase: 'CONSTRUCTED',
    startupPhaseAtMs: Date.now(),
    loopTicks: 0,
  };
  private readonly historyLogger: TradeHistoryLogger;
  private readonly symbolStateStores = new Map<string, StateStore>();
  private microEntryNotificationKeys = new Set<string>();
  private readonly positionManagerRouter = new PositionManagerRouter<{
    symbol: string;
    botState: BotState;
    symbolState: StateStore;
  }>();
  private readonly positionLifecycleCore: StrategyPositionLifecycleCore;
  private readonly positionRecovery: PositionRecoveryService;
  private readonly positionProtection: PositionProtectionService;
  private readonly runtimeConfig: TradingRuntimeConfigService;
  private readonly strategyHistory: StrategyHistoryService;
  private readonly riskSession: StrategyRiskSessionService;
  private readonly telemetryJsonlSink = new JsonlStrategyTelemetrySink(
    'data/strategy-telemetry/events-v2.jsonl',
  );
  private readonly strategyTelemetry = new StrategyTelemetryBus([this.telemetryJsonlSink]);
  private readonly decisionJsonlSink = new JsonlDecisionEvidenceSink(
    'data/strategy-blackbox/strategy-decisions/decisions-v2.jsonl',
  );
  private readonly decisionEvidenceSink = new DecisionEvidenceTelemetrySink(
    this.decisionJsonlSink,
    this.strategyTelemetry,
  );
  private readonly marketSnapshotEvidenceSink = new JsonlMarketSnapshotSink(
    'data/strategy-blackbox/market-snapshots/snapshots-v2.jsonl',
  );
  private readonly sharedStrategyExecution: StrategyExecutionPort;
  private readonly microBurstStrategyRouter = new StrategyRouter<MicroBurstStrategyContext>();
  private readonly microBurstIdentity: StrategyIdentity;
  private readonly strategyRuntimeCoordinator: StrategyRuntimeCoordinator;
  private readonly microAdmissionDiagnostics: EntryGateDiagnostics;
  private readonly microExitObservation: MicroBurstExitObservation;
  private readonly shutdown = new RuntimeShutdown();
  private readonly microBurstEntryInFlightSymbols = new Set<string>();
  private microSettlementTask?: Promise<void>;
  private microBurstEntryInFlight = false;
  private readonly sharedEntryReservation = new SharedEntryReservation();

  constructor(
    private deps: TradingServiceDeps,
    private config: TradingServiceConfig,
  ) {
    this.microExitObservation = new MicroBurstExitObservation({
      append: (record) =>
        this.deps.logger.info('micro_burst_exit_decision', {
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
    this.microAdmissionDiagnostics = new EntryGateDiagnostics(deps.logger, 'MICRO_BURST', () =>
      Date.now(),
    );
    if (deps.entryCoordinator || deps.closeCoordinator) this.acceptingEntries = false;
    this.historyLogger = deps.historyLogger ?? new TradeHistoryLogger({ logger: deps.logger });
    this.runtimeConfig = new TradingRuntimeConfigService(deps.configManager);
    this.deps.microBurstProspectiveExit?.setEnabled(
      this.runtimeConfig.getMicroBurstConfig().prospectiveValidation?.enabled === true,
    );
    this.riskSession = new StrategyRiskSessionService({
      state: deps.state,
      logger: deps.logger,
      getTradingMode: () => this.getTradingMode(),
      readClosedOutcomes: async () =>
        deps.closedTradeOutcomeReader?.() ??
        readStrategyClosedTradeOutcomes(undefined, this.getTradingMode()),
      now: () => Date.now(),
    });
    this.microBurstIdentity = createMicroBurstIdentity();
    this.positionProtection = new PositionProtectionService({
      stopCoordinator: deps.stopCoordinator,
      closeCoordinator: deps.closeCoordinator,
      exchange: deps.exchange,
      logger: deps.logger,
      getProtectionConfig: () => this.runtimeConfig.getProtectionConfig(),
      getImmediateTriggerBufferPct: () => DEFAULT_IMMEDIATE_TRIGGER_BUFFER_PCT,
      logTradeEvent: (symbol, event, input) => this.logTradeEvent(symbol, event, input),
    });
    const entryRecovery = new MicroEntryRecoveryService({
      exchange: deps.exchange,
      stateForSymbol: (symbol) => this.stateForSymbol(symbol),
      protection: this.positionProtection,
    });
    const historicalClose =
      deps.microNetLossLedger && deps.stopCoordinator
        ? new MicroHistoricalCloseService({
            exchange: deps.exchange,
            ledger: deps.microNetLossLedger,
            stops: deps.stopCoordinator,
            stopping: () => this.runtimeStopping,
          })
        : undefined;
    deps.entryCoordinator?.registerPositionRecovery(async (request, order) => {
      // Startup runs before producers; periodic recovery must not overlap entry or management tasks.
      if (this.runtimeStopping || this.activeRuntimeTasks.size || this.microBurstEntryInFlight)
        return;
      return this.trackRuntimeTask(async () => {
        const reservation = this.acquireSharedEntryReservation(request.intent.symbol);
        if (!reservation.acquired) return;
        try {
          const closed = await historicalClose?.recover(
            request,
            order,
            this.stateForSymbol(request.intent.symbol),
          );
          if (closed) {
            deps.logger.info('micro_historical_close_verified', {
              symbol: closed.identity.symbol,
              closedAtMs: closed.identity.closedAtMs,
              protection: 'RETIRED_AFTER_CONFIRMED_FLAT',
            });
            return closed;
          }
          // A durable historical-close marker must never reconstruct a ghost position.
          if (
            this.stateForSymbol(request.intent.symbol).get().microHistoricalClose?.identity
              .tradeId === request.parentTradeId
          )
            return;
          const result = await entryRecovery.recover(request, order);
          deps.logger.info('entry_position_recovery', {
            symbol: request.intent.symbol,
            tradeId: request.parentTradeId,
            ...result,
          });
        } finally {
          reservation.release();
        }
      });
    });
    this.positionRecovery = new PositionRecoveryService({
      exchange: deps.exchange,
      logger: deps.logger,
      notifier: deps.notifier,
      globalState: deps.state,
      configSymbols: this.config.symbols,
      getLiveSymbols: () => this.getUniverseSymbols(),
      stateForSymbol: (symbol) => this.stateForSymbol(symbol),
      isEntryRecoveryPending: (symbol) =>
        this.microBurstEntryInFlightSymbols.has(symbol) ||
        Boolean(deps.entryCoordinator?.blockedReason()),
      // Metrics exclusion does not revoke verified position ownership.
      isVerifiedBotOwnedState: (state) =>
        (state.positionOwner === 'BOT' || isRetiredPositionOwner(state.positionOwner)) &&
        state.tradeOrigin === 'BOT' &&
        state.ownershipStatus === 'VERIFIED',
      isLegacyBotOwnedState: (state) => this.isLegacyBotOwnedState(state),
      requireBrackets: () => this.runtimeConfig.getRiskConfig().requireBrackets,
      ensureBrackets: (symbol, side, entryPrice, leverage, position, state, overrides) =>
        this.positionProtection.ensureBrackets(
          symbol,
          side,
          entryPrice,
          leverage,
          position,
          state,
          overrides,
        ),
    });
    this.strategyHistory = new StrategyHistoryService({
      logger: deps.logger,
      historyLogger: this.historyLogger,
      tradingMode: () => this.getTradingMode(),
      strategyIdentity: (strategy) => this.strategyIdentity(strategy),
      strategyForSymbol: (symbol, tradeId) => this.strategyForSymbol(symbol, tradeId),
      tradesToday: () => this.riskSession.snapshot().tradesToday,
      consecutiveLosses: () => this.riskSession.snapshot().consecutiveLosses,
    });
    this.sharedStrategyExecution = new TelemetryStrategyExecutionPort(
      new SharedStrategyExecutionService(deps.exchange, deps.logger, {
        sizeContextualEntry: (intent, filters) =>
          sizeMicroBurstLiveEntry(deps.exchange, intent, filters, () =>
            this.strategyRuntimeCoordinator.readMicroBurstExecutionBook(intent.symbol),
          ),
        entryCoordinator: deps.entryCoordinator,
        stopCoordinator: deps.stopCoordinator,
        captureProtectionIdentity: (intent) => {
          const store = this.stateForSymbol(intent.symbol);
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
        isEntryCurrent: (intent, quantity) => {
          const isMicro = intent.identity.strategyId === 'MICRO_BURST';
          const admitted =
            this.acceptingEntries &&
            !this.microSettlementTask &&
            !deps.stopCoordinator?.blockedReason() &&
            !deps.closeCoordinator?.blockedReason() &&
            !this.runtimeStopping &&
            isMicro;
          if (!admitted) return false;
          if (intent.identity.strategyVersion === 'MICRO' && this.microNetLossBlockedReason())
            return false;
          if (intent.identity.strategyVersion === 'MICRO') {
            const cfg = this.runtimeConfig.getMicroBurstConfig();
            const provenance = this.runtimeConfig.getMicroBurstProvenance(cfg);
            if (
              !cfg.enabled ||
              cfg.mode !== 'LIVE' ||
              cfg.symbols[intent.symbol]?.enabled !== true ||
              cfg.exitPolicy?.contextualPolicyVersion !== 'MICRO' ||
              !hasMicroBurstLiveAuthority(
                intent.identity,
                provenance.configHash,
                provenance.codeCommitSha,
              )
            )
              return false;
          }
          const validationAtMs = Date.now();
          const reason = this.strategyRuntimeCoordinator.validateMicroBurstEntryMarket(
            intent,
            quantity,
          );
          const book = this.strategyRuntimeCoordinator.readMicroBurstExecutionBook(intent.symbol);
          const inputFreshness =
            intent.metadata.inputFreshness !== null &&
            typeof intent.metadata.inputFreshness === 'object'
              ? (intent.metadata.inputFreshness as Record<string, unknown>)
              : undefined;
          const signalSnapshotAtMs = Number(intent.metadata.signalSnapshotAtMs);
          const validationSample = {
            executionStage: 'FINAL_PREPARED_SEND',
            symbol: intent.symbol,
            side: intent.side,
            decisionId: this.microDecisionIdFromIntent(intent),
            signalId:
              typeof intent.metadata.signalId === 'string' ? intent.metadata.signalId : undefined,
            validationAtMs,
            signalSnapshotAtMs,
            signalAgeMs: Number.isFinite(signalSnapshotAtMs)
              ? validationAtMs - signalSnapshotAtMs
              : undefined,
            requestAgeMs: validationAtMs - intent.requestedAt,
            bookStatus: book?.status,
            bookObservedAtMs: book?.observedAtMs,
            bookAgeMs:
              book && Number.isFinite(book.observedAtMs)
                ? validationAtMs - book.observedAtMs
                : undefined,
            executableSpreadBps:
              book?.bidDepth[0]?.price && book.askDepth[0]?.price
                ? priceDistanceToBps(book.bidDepth[0].price, book.askDepth[0].price)
                : undefined,
            inputFreshness,
            inputFreshnessEvidence:
              inputFreshness === undefined
                ? 'MISSING'
                : {
                    schemaVersion: inputFreshness.schemaVersion,
                    signalAsOfMs: inputFreshness.signalAsOfMs,
                    candleCloseTimeMs: inputFreshness.candleCloseTimeMs,
                    hasFlow: inputFreshness.flow !== undefined,
                    hasBook: inputFreshness.book !== undefined,
                  },
            executableBookEvidence: book
              ? {
                  available: true,
                  status: book.status,
                  observedAtMs: book.observedAtMs,
                  bidLevels: book.bidDepth.length,
                  askLevels: book.askDepth.length,
                }
              : { available: false },
            quantity,
          };
          const validationElapsedMs = Date.now() - validationAtMs;
          if (reason) {
            this.recordMicroAdmissionDenied({
              ...validationSample,
              reason,
              validationElapsedMs,
              admissionElapsedMs: validationAtMs - intent.requestedAt,
            });
          } else {
            this.deps.logger.info('micro_burst_entry_final_validation_passed', {
              ...validationSample,
              validationElapsedMs,
            });
          }
          return reason === undefined;
        },
        feeBufferPct: deps.configManager.trading?.fee_buffer_pct ?? CONFIG.FEE_BUFFER_PCT ?? 0.05,
        confirmationAttempts: 3,
        confirmationDelaysMs: [300, 500, 1000],
        maxMarketOpenAttempts: 6,
        isMarketOpenAmbiguous: (symbol) =>
          this.stateForSymbol(symbol).get().marketOpenAmbiguous === true,
        markMarketOpenAmbiguous: (symbol, clientOrderId) =>
          this.stateForSymbol(symbol).set({
            marketOpenAmbiguous: true,
            marketOpenClientOrderId: clientOrderId,
          }),
        clearMarketOpenAmbiguity: (symbol) =>
          this.stateForSymbol(symbol).set({
            marketOpenAmbiguous: false,
            marketOpenClientOrderId: undefined,
          }),
      }),
      this.strategyTelemetry,
    );
    const mbConfig = this.runtimeConfig.getMicroBurstConfig();
    this.microBurstStrategyRouter.register(
      new MicroBurstStrategy(
        this.microBurstIdentity,
        mbConfig.enabled && mbConfig.mode === 'LIVE'
          ? 'LIVE'
          : isMicroBurstShadowMode(mbConfig)
            ? 'SHADOW'
            : 'OFF',
        mbConfig.contextualRisk &&
        this.microBurstIdentity.strategyVersion === 'MICRO' &&
        /^sha256:[a-f0-9]{64}$/.test(this.microBurstIdentity.configHash ?? '') &&
        /^[a-f0-9]{40}$/.test(this.microBurstIdentity.codeCommitSha)
          ? createMicroBurstTradePolicy(
              this.microBurstIdentity,
              mbConfig.contextualRisk,
              mbConfig.exitPolicy,
            ).config
          : mbConfig.exitPolicy,
      ),
    );
    this.strategyRuntimeCoordinator = new StrategyRuntimeCoordinator({
      exchange: deps.exchange,
      logger: deps.logger,
      clock: { now: () => Date.now() },
      microBurstStrategyRouter: this.microBurstStrategyRouter,
      decisionSink: this.decisionEvidenceSink,
      marketSnapshotSink: this.marketSnapshotEvidenceSink,
      microBurstLiveTrading: {
        open: (request) => this.openMicroBurstLivePosition(request),
      },
      microBurstProspectiveExit: this.deps.microBurstProspectiveExit
        ? {
            source: this.deps.microBurstProspectiveExit,
            bus: this.deps.microBurstProspectiveExit,
          }
        : undefined,
    });
    this.positionLifecycleCore = new StrategyPositionLifecycleCore({
      exchange: deps.exchange,
      logger: deps.logger,
      notifier: deps.notifier,
      defaultLeverage: () => this.runtimeConfig.getProtectionConfig().leverage,
      // External and legacy positions always keep brackets; micro owns its own stop policy.
      requireBrackets: () => true,
      getProtectionConfig: () => this.runtimeConfig.getProtectionConfig(),
      getGuardianConfig: (_symbol, protectionConfig) =>
        this.runtimeConfig.getGuardianConfig(protectionConfig),
      isVerifiedBotOwnedState: (state) => this.isVerifiedBotOwnedState(state),
      isLegacyBotOwnedState: (state) => this.isLegacyBotOwnedState(state),
      consecutiveLosses: () => this.riskSession.snapshot().consecutiveLosses,
      calculateRoe: (side, entryPrice, markPrice, leverage) =>
        this.calculateRoe(side, entryPrice, markPrice, leverage),
      entryMargin: (state) => this.entryMargin(state),
      pnlFromRoe: (margin, roe) => this.pnlFromRoe(margin, roe),
      roundPrice: (price, filters) => this.positionProtection.roundPrice(price, filters),
      isBetterStop: (side, next, previous) =>
        this.positionProtection.isBetterStop(side, next, previous),
      formatRoe,
      notifyExit: (symbol, side, reason, state, exit) =>
        this.notifyExit(symbol, side, reason, state, exit),
      logTradeEvent: async (strategyId, symbol, event, input) => {
        await this.logTradeEvent(symbol, event, input);
        const state = this.stateForSymbol(symbol).get();
        const upper = event.toUpperCase();
        const eventType =
          upper.includes('EXIT') || upper.includes('CLOSED')
            ? 'EXIT'
            : upper.includes('GUARD') ||
                upper.includes('STOP') ||
                upper.includes('TRAIL') ||
                upper.includes('BREAK_EVEN') ||
                upper.includes('PROTECT')
              ? 'GUARD_RESULT'
              : 'POSITION_EVENT';
        if (strategyId !== 'EXTERNAL') {
          await this.strategyTelemetry.publish({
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
        }
      },
      safeMoveCloseStop: (input) => this.positionProtection.moveCloseStop(input),
      ensureBrackets: (symbol, side, entryPrice, leverage, position, state, overrides) =>
        this.positionProtection.ensureBrackets(
          symbol,
          side,
          entryPrice,
          leverage,
          position,
          state,
          overrides,
        ),
      replaceBracketsForNewEntryPrice: (symbol, side, entryPrice, leverage, position, state) =>
        this.positionProtection.replaceBracketsForNewEntryPrice(
          symbol,
          side,
          entryPrice,
          leverage,
          position,
          state,
        ),
      reconcilePositionSize: (input) => this.positionProtection.reconcilePositionSize(input),
    });
    this.positionManagerRouter.register(
      new MicroBurstPositionManager(
        this.positionLifecycleCore,
        mbConfig.exitPolicy,
        {
          authorizeContextual: (context, digest) => {
            const state = context.symbolState.get();
            return (
              !!this.deps.entryCoordinator &&
              !!this.deps.stopCoordinator &&
              !!this.deps.closeCoordinator &&
              state.positionOwner === 'BOT' &&
              isMicroBurstStrategy(state.lastStrategy) &&
              isMicroBurstPolicy(state.lastStrategyVersion) &&
              state.lastStrategyFreezeState === 'FROZEN_LIVE' &&
              state.lastTradeId === context.botState.lastTradeId &&
              state.lastOrderId === context.botState.lastOrderId &&
              state.mode === context.botState.mode &&
              isMicroBurstTradePolicy(state.microBurstTradePolicy, {
                strategyId: 'MICRO_BURST',
                strategyVersion: 'MICRO',
                configHash: state.lastConfigHash,
                codeCommitSha: state.lastCodeCommitSha ?? '',
              }) &&
              state.microBurstTradePolicy.digest === digest
            );
          },
          close: async (context, decision) => {
            if (this.deps.closeCoordinator) {
              const closed = await this.deps.closeCoordinator.closeManaged(
                context.symbol,
                context.symbolState,
                this.positionProtection,
                context.botState,
              );
              if (closed) {
                this.deps.microBurstProspectiveExit?.publishRealPositionClosed(
                  context.botState.lastTradeId ?? '',
                  Date.now(),
                );
              }
              return closed;
            }
            const closeIdentity = { ...context.botState };
            const closeStartedAt = Date.now();
            const position = await this.deps.exchange.readActivePosition(
              context.symbol,
              context.side,
            );
            if (position) {
              await this.deps.exchange.closeSideMarketSafe(
                context.symbol,
                context.side,
                position.qtyAbs,
                position.sideMode,
                decision.reason,
              );
            }
            let remaining: PositionInfo | null = null;
            let flatObservations = 0;
            for (let attempt = 0; attempt < 3 && flatObservations < 2; attempt++) {
              if (attempt > 0) await this.sleep(300);
              remaining = await this.deps.exchange.readActivePosition(context.symbol, context.side);
              flatObservations = remaining === null ? flatObservations + 1 : 0;
            }
            if (remaining || flatObservations < 2) {
              this.deps.logger.error('micro_burst_live_close_not_flat', {
                symbol: context.symbol,
                side: context.side,
                tradeId: context.botState.lastTradeId,
                remainingQuantity: remaining?.qtyAbs ?? 0,
              });
              return false;
            }
            try {
              if (
                !(await this.positionProtection.cleanupMicroCloseOrders(
                  context.symbol,
                  context.symbolState,
                  closeIdentity,
                ))
              )
                return false;
            } catch (error) {
              this.deps.logger.error('micro_burst_live_close_order_cleanup_failed', {
                symbol: context.symbol,
                side: context.side,
                tradeId: context.botState.lastTradeId,
                error: String(error),
              });
              return false;
            }
            const fillLookupStart = position
              ? closeStartedAt
              : (context.botState.lastEntryAt ?? closeStartedAt);
            const closeFills = await this.deps.exchange
              .getRecentFills(context.symbol, fillLookupStart, 100)
              .catch(() => []);
            const expectedCloseSide = context.side === 'LONG' ? 'SELL' : 'BUY';
            const realizedFills = closeFills.filter(
              (fill) =>
                fill.side === expectedCloseSide &&
                typeof fill.realizedPnl === 'number' &&
                Number.isFinite(fill.realizedPnl),
            );
            const realizedPnl = realizedFills.reduce(
              (total, fill) => total + (fill.realizedPnl ?? 0) - (fill.commission ?? 0),
              0,
            );
            const estimatedPnl =
              context.side === 'LONG'
                ? (context.exitContext.currentPrice - context.exitContext.entryPrice) *
                  (position?.qtyAbs ?? context.botState.lastEntryQty ?? 0)
                : (context.exitContext.entryPrice - context.exitContext.currentPrice) *
                  (position?.qtyAbs ?? context.botState.lastEntryQty ?? 0);
            const pnlVerified = realizedFills.length > 0;
            if (this.deps.stopCoordinator) {
              if (
                (await this.deps.exchange.readFreshActivePosition?.(
                  context.symbol,
                  context.side,
                )) !== null
              )
                return false;
              const current = context.symbolState.get();
              if (
                current.positionOwner !== 'BOT' ||
                current.lastTradeId !== closeIdentity.lastTradeId ||
                current.lastOrderId !== closeIdentity.lastOrderId ||
                current.lastSide !== closeIdentity.lastSide ||
                current.lastStrategy !== closeIdentity.lastStrategy ||
                current.mode !== closeIdentity.mode ||
                current.lastEntryAt !== closeIdentity.lastEntryAt
              )
                return false;
            }
            if (
              !(await this.positionProtection.persistMicroOperationalClose(
                context.symbolState,
                closeIdentity,
                {
                  lastExitAt: Date.now(),
                  lastExitReason: decision.reason,
                  microBurstPnlUnverified: !pnlVerified,
                  microBurstPnlUnverifiedAt: pnlVerified ? undefined : Date.now(),
                },
              ))
            )
              return false;
            if (!pnlVerified) {
              this.deps.logger.error('micro_burst_close_pnl_unverified_quarantine', {
                symbol: context.symbol,
                side: context.side,
                tradeId: context.botState.lastTradeId,
              });
            }
            await this.notifyExit(context.symbol, context.side, decision.reason, context.botState, {
              exitPrice: context.exitContext.currentPrice,
              finalRoe: context.exitContext.unrealizedRoe,
              pnl: realizedFills.length > 0 ? realizedPnl : estimatedPnl,
              pnlEstimated: realizedFills.length === 0,
            });
            this.deps.microBurstProspectiveExit?.publishRealPositionClosed(
              context.botState.lastTradeId ?? '',
              Date.now(),
            );
            return true;
          },
          moveStop: async (context, decision) => {
            if (decision.requestedStopPrice === undefined) return false;
            if (isMicroBurstPolicy(context.botState.lastStrategyVersion)) {
              const policy = context.botState.microBurstTradePolicy as { digest: string };
              const filters = await this.deps.exchange.getSymbolFilters(
                context.symbol,
                context.exitContext.leverage,
              );
              const target = this.positionProtection.roundPrice(
                decision.requestedStopPrice,
                filters,
              );
              return (
                (await this.deps.stopCoordinator?.tighten(
                  context.symbol,
                  context.symbolState,
                  target,
                  policy.digest,
                )) ?? false
              );
            }
            const position = await this.deps.exchange.readActivePosition(
              context.symbol,
              context.side,
            );
            if (!position) return false;
            const filters = await this.deps.exchange.getSymbolFilters(
              context.symbol,
              context.exitContext.leverage,
            );
            const stopPrice = this.positionProtection.roundPrice(
              decision.requestedStopPrice,
              filters,
            );
            const moved = await this.positionProtection.moveCloseStop({
              symbol: context.symbol,
              side: context.side,
              tradeId: context.botState.lastTradeId,
              entryPrice: context.exitContext.entryPrice,
              markPrice: context.exitContext.currentPrice,
              leverage: context.exitContext.leverage,
              quantity: position.qtyAbs,
              position,
              newStopPrice: stopPrice,
              currentRoe: context.exitContext.unrealizedRoe,
              peakRoe: context.botState.peakRoe ?? 0,
              protectedRoe: 0,
              reason: 'MOVE_SL_BE',
              useClosePosition: false,
            });
            if (moved.moved) {
              context.symbolState.set({
                breakEvenArmed: true,
                breakEvenExecuted: true,
                lastBreakEvenStop: stopPrice,
                lastStopPrice: stopPrice,
              });
            }
            return moved.moved;
          },
        },
        undefined,
        this.microExitObservation,
      ),
    );
  }

  private getTradingMode(): string {
    return this.config.tradingMode || CONFIG.TRADING_MODE;
  }

  private getUniverseSymbols(): string[] {
    return this.runtimeConfig.getUniverseSymbols(this.config.symbols);
  }

  private normalizeSymbol(symbol: string): string {
    return String(symbol || '')
      .trim()
      .toUpperCase();
  }

  private finiteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
  }

  private isVerifiedBotOwnedState(state: BotState): boolean {
    return (
      (state.positionOwner === 'BOT' || isRetiredPositionOwner(state.positionOwner)) &&
      state.tradeOrigin === 'BOT' &&
      state.ownershipStatus === 'VERIFIED' &&
      state.eligibleForBotMetrics === true
    );
  }

  private isLegacyBotOwnedState(state: BotState): boolean {
    return (
      !this.isVerifiedBotOwnedState(state) &&
      state.mode !== 'IDLE' &&
      isRetiredStrategyTradeId(state.lastTradeId)
    );
  }

  private stateForSymbol(symbol: string): StateStore {
    const normalized = this.normalizeSymbol(symbol);
    const scopedFactory = this.deps.state.forSymbol;
    if (typeof scopedFactory !== 'function') return this.deps.state;
    const cached = this.symbolStateStores.get(normalized);
    if (cached) return cached;
    const scoped = scopedFactory.call(this.deps.state, normalized);
    this.symbolStateStores.set(normalized, scoped);
    return scoped;
  }

  getRuntimeSnapshot(): RuntimeSnapshot {
    const riskSession = this.riskSession.snapshot();
    const liquidityStressBySymbol: Record<string, number> = {};
    const liquidityStressStatusBySymbol: Record<string, 'NO_DATA' | 'FRESH' | 'STALE'> = {};
    const liquidityStressAgeMsBySymbol: Record<string, number | undefined> = {};
    const liquidityStressInputVersionBySymbol: Record<
      string,
      typeof LIQUIDITY_STRESS_INPUT_VERSION
    > = {};
    const now = Date.now();
    for (const symbol of this.config.symbols) {
      const status = this.strategyRuntimeCoordinator.readLiquidityStatus(
        symbol,
        now,
        LIQUIDITY_STRESS_FRESHNESS_WINDOW_MS,
      );
      if (!status) continue;
      liquidityStressBySymbol[symbol] = status.stress;
      liquidityStressStatusBySymbol[symbol] = status.status;
      liquidityStressAgeMsBySymbol[symbol] = status.receiveAgeMs;
      liquidityStressInputVersionBySymbol[symbol] =
        status.inputVersion ?? LIQUIDITY_STRESS_INPUT_VERSION;
    }
    const micro = this.runtimeConfig.getMicroBurstConfig();
    return {
      tradingMode: this.getTradingMode(),
      isRunning: this.isRunning,
      entryMutationBlockedReason: this.deps.entryCoordinator?.blockedReason(),
      entryPreparationTiming: this.deps.entryCoordinator?.getTimingHealth(),
      stopMutationBlockedReason: this.deps.stopCoordinator?.blockedReason(),
      closeMutationBlockedReason: this.deps.closeCoordinator?.blockedReason(),
      tradesToday: riskSession.tradesToday,
      consecutiveLosses: riskSession.consecutiveLosses,
      dailyStartBalance: riskSession.dailyStartBalance,
      dailyPnlPct: riskSession.dailyPnlPct,
      lastTradeDayReset: riskSession.lastTradeDayReset,
      liquidityStressBySymbol,
      liquidityStressStatusBySymbol,
      liquidityStressAgeMsBySymbol,
      liquidityStressInputVersionBySymbol,
      microBurstReadiness: this.strategyRuntimeCoordinator.getMicroBurstReadiness(),
      microBurst: { enabled: micro.enabled, mode: micro.mode },
    };
  }

  getMicroBurstReadiness(): MicroBurstRuntimeReadiness | null {
    return this.strategyRuntimeCoordinator.getMicroBurstReadiness();
  }

  getMarketDataDiagnostics(): Record<string, unknown> {
    return {
      runtimeProgress: this.runtimeProgress,
      ...this.strategyRuntimeCoordinator.getMarketDataDiagnostics(),
      blackBoxStorage: {
        decisions: this.decisionJsonlSink.health(),
        snapshots: this.marketSnapshotEvidenceSink.health(),
        telemetry: this.telemetryJsonlSink.health(),
        observation: this.strategyTelemetry.health(),
      },
    };
  }

  private startupTask?: Promise<void>;
  private loopTask?: Promise<void>;

  async start(startLoop = true): Promise<void> {
    if (this.runtimeStopping) throw new Error('RUNTIME_STOPPING');
    this.markRuntimeProgress('STARTING', 'START_REQUESTED');
    if (!this.startupTask) {
      this.acceptingEntries = false;
      // Publish before initialization callbacks so reentrant stop can await startup.
      this.startupTask = Promise.resolve().then(() => this.initializeRuntime());
    }
    try {
      await this.startupTask;
    } catch (error) {
      this.runtimeProgress = {
        ...this.runtimeProgress,
        status: 'FAILED',
        startupError: String(error),
      };
      throw error;
    }
    if (startLoop && !this.runtimeStopping) {
      this.markRuntimeProgress('RUNNING', 'LOOP_STARTING');
      this.runtimeProgress = {
        ...this.runtimeProgress,
        loopStartedAtMs: Date.now(),
      };
      this.loopTask ??= Promise.resolve().then(() => this.runLoop());
      await this.loopTask;
    }
  }

  private async initializeRuntime(): Promise<void> {
    if (this.runtimeStopping) return;
    this.acceptingEntries = false;
    this.markRuntimeProgress('STARTING', 'STOP_COORDINATOR_STARTING');
    await this.deps.stopCoordinator?.start();
    if (this.runtimeStopping) return;
    this.markRuntimeProgress('STARTING', 'CLOSE_COORDINATOR_STARTING');
    await this.deps.closeCoordinator?.start();
    if (this.runtimeStopping) return;
    this.markRuntimeProgress('STARTING', 'CLOSE_RECONCILIATION');
    await this.deps.closeCoordinator?.reconcile(
      (symbol) => this.stateForSymbol(symbol),
      this.positionProtection,
    );
    if (this.runtimeStopping) return;
    this.markRuntimeProgress('STARTING', 'ENTRY_COORDINATOR_STARTING');
    await this.deps.entryCoordinator?.start();
    if (this.runtimeStopping) return;
    this.markRuntimeProgress('STARTING', 'STOP_RECONCILIATION');
    await this.deps.stopCoordinator?.reconcileClosed((symbol) => this.stateForSymbol(symbol));
    if (this.runtimeStopping) return;
    this.markRuntimeProgress('STARTING', 'EXCHANGE_BOOTSTRAP');
    const { logger, notifier, exchange } = this.deps;
    const identity = readStartupIdentity();
    logger.info('runtime_boot', { ...identity });
    const tradingMode = this.getTradingMode();
    let startupWalletBalance: number | null = null;
    try {
      startupWalletBalance = await exchange.getUSDTBalance();
    } catch (error) {
      logger.warn('startup_wallet_balance_unavailable', { error });
    }
    const startupAccount = await this.readEntryAccountSnapshot(startupWalletBalance ?? undefined);
    await this.riskSession.restore();

    const startupSymbols = this.getUniverseSymbols();
    const firstSymbol = startupSymbols[0] ?? this.config.symbols[0];
    const protection = this.runtimeConfig.getProtectionConfig();
    const risk = this.runtimeConfig.getRiskConfig();
    const guardian = this.runtimeConfig.getGuardianConfig(protection);

    await this.positionRecovery.migrateLegacyGlobalStateToFirstLiveSymbol();
    await this.positionRecovery.attachOpenExchangePositionsToSymbolState();

    const startupPositions: PositionMessageInput[] = [];
    for (const symbol of startupSymbols) {
      const symbolState = this.stateForSymbol(symbol).get();
      if (symbolState.mode === 'IDLE') continue;

      const side = symbolState.lastSide as Side;
      const markPrice = await exchange.getMarkPrice(symbol);
      const position = await exchange.readActivePosition(symbol, side);
      const entryPrice = symbolState.lastEntryPrice || position?.entryPrice || markPrice;
      const leverage =
        position?.leverage ||
        symbolState.lastActualLeverage ||
        symbolState.lastLeverage ||
        protection.leverage;
      const qtyAbs = position?.qtyAbs || symbolState.lastEntryQty || 0;
      const marginUsed =
        position?.isolatedMargin ||
        symbolState.lastEntryMargin ||
        (entryPrice > 0 && leverage > 0 && qtyAbs > 0 ? (entryPrice * qtyAbs) / leverage : 0);
      const durationMs = symbolState.lastEntryAt ? Date.now() - symbolState.lastEntryAt : 0;
      const roi =
        side === 'SHORT'
          ? ((entryPrice - markPrice) / entryPrice) * leverage
          : ((markPrice - entryPrice) / entryPrice) * leverage;
      const pnl =
        typeof position?.unrealizedPnl === 'number' && Number.isFinite(position.unrealizedPnl)
          ? position.unrealizedPnl
          : this.pnlFromRoe(marginUsed, roi);
      const approximateBalance =
        startupWalletBalance !== null ? startupWalletBalance + marginUsed + pnl : null;
      const openOrders = await exchange.listCloseOrdersForSide(symbol, side);
      const ownedOpenOrders = openOrders.filter((order) => order.owner === 'BOT');
      const tpOrder = ownedOpenOrders.find((order) => order.type.includes('TAKE_PROFIT'));
      const slOrder = ownedOpenOrders.find((order) => order.type.includes('STOP'));
      const stopRoe = symbolState.lastStopRoe ?? protection.hardStopRoe ?? -0.15;
      const takeProfitRoe = symbolState.lastTakeProfitRoe ?? protection.tpRoe ?? 0.25;

      startupPositions.push({
        symbol,
        side,
        strategy: symbolState.lastStrategy,
        size: qtyAbs,
        margin: marginUsed,
        leverage,
        roi,
        pnl,
        durationHours: durationMs / 3600000,
        tpPrice: tpOrder?.stopPrice,
        slPrice: slOrder?.stopPrice,
        tpRoe: takeProfitRoe,
        slRoe: stopRoe,
      });
      await this.logAccountSnapshot({
        symbol,
        walletBalance: startupAccount.walletBalance ?? startupWalletBalance ?? undefined,
        availableBalance: startupAccount.availableBalance,
        unrealizedPnl: pnl,
        positionOpen: true,
        side,
        entryPrice,
        markPrice,
        roe: roi,
        marginUsed,
        quantity: qtyAbs,
        leverage,
        metadata: { event: 'startup' },
      });
      if (approximateBalance !== null && startupAccount.equityTotal === undefined) {
        logger.debug('startup_approximate_balance', { symbol, approximateBalance });
      }
    }

    if (startupPositions.length === 0) {
      await this.logAccountSnapshot({
        symbol: firstSymbol,
        walletBalance: startupAccount.walletBalance ?? startupWalletBalance ?? undefined,
        availableBalance: startupAccount.availableBalance,
        positionOpen: false,
        metadata: { event: 'startup' },
      });
    }

    const startupMsg = formatStartupMessage({
      identity,
      microBurst: this.runtimeConfig.getMicroBurstConfig(),
      mode: {
        tradingMode,
        liveEnabled: this.runtimeConfig.getMicroBurstConfig().mode === 'LIVE',
        strategy: 'MICRO_BURST',
        shortsEnabled: true,
        activeSymbols: startupSymbols,
      },
      account: {
        walletBalance: startupAccount.walletBalance ?? startupWalletBalance ?? undefined,
        equityTotal: startupAccount.equityTotal,
        availableBalance: startupAccount.availableBalance,
      },
      config: {
        leverage: protection.leverage,
        maxHoldHours: Number(protection.maxHoldMs ?? 0) / 3600000,
        trailingEnabled: (guardian.trailingActivationRoe ?? 0) > 0,
        trailingActivationRoe: guardian.trailingActivationRoe,
        trailingCallbackRoe: guardian.trailingCallbackRoe,
        stopRoe: protection.hardStopRoe,
        takeProfitRoe: protection.tpRoe,
        maxTradesPerDay: risk.maxTradesPerDay,
        dailyLossStopPct: risk.dailyLossStopPct,
        requireBrackets: risk.requireBrackets,
      },
      activePositions: startupPositions,
    });
    void Promise.resolve()
      .then(() => notifier.sendMessage(startupMsg))
      .catch((error) => {
        // Telegram is operational telemetry, not a prerequisite for trading.
        logger.error('startup_telegram_notification_failed', { error: String(error) });
      });
    for (const symbol of this.config.symbols) {
      // Existing-position protection needs candles even without entry producers.
      this.deps.exchange.subscribeToCandles(symbol);
    }

    if (this.runtimeStopping) return;
    this.markRuntimeProgress('STARTING', 'MICRO_SETTLEMENT_RECONCILIATION');
    await this.deps.microNetLossLedger?.ready();
    if (this.runtimeStopping) return;
    await this.reconcileMicroNetSettlements();
    if (this.runtimeStopping) return;
    this.isRunning = true;
    this.acceptingEntries = true;
    this.runtimeStopping = false;

    const mbConfig = this.runtimeConfig.getMicroBurstConfig();
    const microProvenance = this.runtimeConfig.getMicroBurstProvenance(mbConfig);
    this.deps.logger.info('micro_burst_policy_selected', {
      strategy: 'MICRO_BURST',
      policy: 'MICRO',
      mode: mbConfig.mode,
      risk: mbConfig.contextualRisk,
      scoreIsProbability: false,
      deployedCommit: microProvenance.codeCommitSha,
      approvedCommit: this.microBurstIdentity.codeCommitSha,
      effectiveConfigHash: microProvenance.configHash,
      approvedConfigHash: this.microBurstIdentity.configHash,
      declaredAuthorityMatched: hasMicroBurstLiveAuthority(
        this.microBurstIdentity,
        microProvenance.configHash,
        microProvenance.codeCommitSha,
      ),
      ledgerBlockedReason: this.microNetLossBlockedReason() ?? null,
      pendingSafety: this.hasPendingMicroSafety(),
    });
    await this.strategyRuntimeCoordinator.start({
      symbols: startupSymbols,
      microBurstConfig: mbConfig,
      loadMicroBurstProvenance:
        mbConfig.enabled && mbConfig.mode !== 'OFF'
          ? () => this.runtimeConfig.getMicroBurstProvenance(mbConfig)
          : undefined,
    });

    if (this.runtimeStopping) return;

    this.markRuntimeProgress('RUNNING', 'LOOP_READY');

    this.hardWatchdogTimer = setInterval(() => {
      this.microAdmissionDiagnostics.heartbeat();
      void this.deps.entryCoordinator?.reconcile();
      void this.deps.closeCoordinator?.reconcile(
        (symbol) => this.stateForSymbol(symbol),
        this.positionProtection,
      );
      void this.deps.stopCoordinator?.reconcileClosed((symbol) => this.stateForSymbol(symbol));
      void this.reconcileMicroNetSettlements();
      if (
        this.isRunning &&
        !this.deadlockShutdownStarted &&
        Date.now() - this.lastAlivePulseMs > 180000
      ) {
        this.deadlockShutdownStarted = true;
        this.deps.logger.error('system_deadlock_detected');
        void this.stop().then(
          () => process.exit(1),
          (error) => {
            this.deps.logger.error('system_deadlock_shutdown_failed', { error: String(error) });
            process.exit(1);
          },
        );
      }
    }, 10000);
  }

  stop(): Promise<void> {
    return this.shutdown.stop({
      closeAdmission: () => {
        this.isRunning = false;
        this.acceptingEntries = false;
        this.runtimeStopping = true;
        if (this.hardWatchdogTimer) clearInterval(this.hardWatchdogTimer);
        this.deps.logger.info('trading_runtime_stopped');
      },
      stopProducers: async () => {
        // Initialization may still be adopting/protecting positions or starting a producer.
        // Keep storage open and stop producers only after that work has settled.
        await this.startupTask?.catch(() => undefined);
        await this.strategyRuntimeCoordinator.stop();
      },
      activeTasks: () => [...(this.activeRuntimeTasks ?? [])],
      flushResources: () => [
        ...[this.deps.state, ...this.symbolStateStores.values()].map(
          (store) => () => store.flush?.(),
        ),
        () => this.decisionJsonlSink.drain(),
        () => this.marketSnapshotEvidenceSink.drain(),
        () => this.telemetryJsonlSink.drain(),
        () => this.microExitObservation.close(),
      ],
      closeMutations: async () => {
        const failures: unknown[] = [];
        // Preserve order: stop recovery can still be used while entry work drains.
        for (const coordinator of [
          this.deps.entryCoordinator,
          this.deps.closeCoordinator,
          this.deps.stopCoordinator,
          this.deps.microNetLossLedger,
        ]) {
          try {
            await coordinator?.close();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) throw new RuntimeShutdownError(failures);
      },
    });
  }

  async tick(symbol: string): Promise<void> {
    await this.processSymbol(symbol);
  }

  private async runLoop(): Promise<void> {
    while (this.isRunning) {
      try {
        this.runtimeProgress = {
          ...this.runtimeProgress,
          lastLoopTickAtMs: Date.now(),
          loopTicks: this.runtimeProgress.loopTicks + 1,
        };
        this.riskSession.checkDailyReset();
        const recoverySymbols = [...this.symbolStateStores]
          .filter(
            ([, store]) =>
              store.get().recoveredEntryMutationId !== undefined && store.get().mode !== 'IDLE',
          )
          .map(([symbol]) => symbol);
        for (const symbol of new Set([...this.config.symbols, ...recoverySymbols])) {
          if (!this.isRunning) break;
          await this.processSymbol(symbol);
        }
        if (this.runtimeProgress.startupPhase === 'LOOP_STARTING') {
          this.markRuntimeProgress('RUNNING', 'LOOP_READY');
        }
        await this.sleep(this.config.tickIntervalMs);
        this.runtimeProgress = { ...this.runtimeProgress, lastLoopCompletedAtMs: Date.now() };
      } catch (error) {
        this.deps.logger.error('Loop error', { error: String(error) });
        await this.sleep(1000);
      }
    }
  }

  private markRuntimeProgress(
    status: TradingRuntimeProgress['status'],
    startupPhase: string,
  ): void {
    const now = Date.now();
    this.runtimeProgress = {
      ...this.runtimeProgress,
      status,
      startupPhase,
      startupPhaseAtMs: now,
    };
  }

  private trackRuntimeTask<T>(operation: () => Promise<T>): Promise<T> {
    this.activeRuntimeTasks ??= new Set();
    let resolveTask!: (value: T | PromiseLike<T>) => void;
    let rejectTask!: (reason: unknown) => void;
    const task = new Promise<T>((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });
    this.activeRuntimeTasks.add(task);
    // Handle both outcomes without creating an unobserved rejected finally promise.
    void task.then(
      () => this.activeRuntimeTasks.delete(task),
      () => this.activeRuntimeTasks.delete(task),
    );
    // Preserve synchronous admission/lock acquisition before the first await.
    // Register first so even reentrant shutdown sees the operation in flight.
    try {
      resolveTask(operation());
    } catch (error) {
      rejectTask(error);
    }
    return task;
  }

  private async processSymbol(symbol: string): Promise<void> {
    if (this.runtimeStopping) return;
    return this.trackRuntimeTask(() => this.processSymbolTask(symbol));
  }

  private async processSymbolTask(symbol: string): Promise<void> {
    this.lastAlivePulseMs = Date.now();
    const symbolState = this.stateForSymbol(symbol);
    const botState = symbolState.get();

    try {
      // Micro-burst entries are produced by its own runtime; the loop only
      // supervises open positions and adopts manual/external exchange positions.
      if (botState.mode !== 'IDLE') {
        await this.managePositionByOwner(symbol, botState, symbolState);
        if (symbolState.get().mode !== 'IDLE') return;
      }
      await this.positionRecovery.tryAdoptManualPositionRuntime(symbol);
    } catch (error) {
      this.deps.logger.warn('Process error', { symbol, error: String(error) });
    }
  }

  private async openMicroBurstLivePosition(request: MicroBurstLiveEntryRequest): Promise<boolean> {
    if (this.acceptingEntries === false) {
      this.recordMicroAdmissionDenied({
        symbol: request.symbol,
        side: request.side,
        reason: 'ENTRY_ADMISSION_CLOSED',
        decisionId: this.microDecisionId(request),
        admissionElapsedMs: Date.now() - request.requestedAt,
      });
      return false;
    }
    const preparationTimer = setTimeout(() => {
      this.notifyMicroEntryOutcome(
        {
          symbol: request.symbol,
          side: request.side,
          decisionId: this.microDecisionId(request),
          reason: 'MICRO_PREPARATION_PROLONGED',
          admissionElapsedMs: Date.now() - request.requestedAt,
          orderState: 'PENDING',
        },
        'PREPARATION_PROLONGED',
      );
    }, 15_000);
    preparationTimer.unref?.();
    try {
      return await this.trackRuntimeTask(() => this.openMicroBurstLivePositionTask(request));
    } finally {
      clearTimeout(preparationTimer);
    }
  }

  private async openMicroBurstLivePositionTask(
    request: MicroBurstLiveEntryRequest,
  ): Promise<boolean> {
    if (this.acceptingEntries === false) {
      this.recordMicroAdmissionDenied({
        symbol: request.symbol,
        side: request.side,
        reason: 'ENTRY_ADMISSION_CLOSED',
        decisionId: this.microDecisionId(request),
        admissionElapsedMs: Date.now() - request.requestedAt,
      });
      return false;
    }
    const config = this.runtimeConfig.getMicroBurstConfig();
    {
      const reason = this.microNetLossBlockedReason();
      if (reason) {
        this.recordMicroAdmissionDenied({
          symbol: request.symbol,
          side: request.side,
          reason,
          decisionId: this.microDecisionId(request),
          admissionElapsedMs: Date.now() - request.requestedAt,
        });
        return false;
      }
    }
    const provenance = this.runtimeConfig.getMicroBurstProvenance(config);
    let contextualPolicy: ReturnType<typeof createMicroBurstTradePolicy>;
    {
      if (
        !this.deps.entryCoordinator ||
        !this.deps.stopCoordinator ||
        !this.deps.closeCoordinator ||
        !this.deps.exchange.readMicroBurstEntryRisk ||
        !this.deps.exchange.readMicroBurstExitCosts ||
        !this.deps.exchange.readMicroBurstSettlement ||
        !this.deps.exchange.readTriggeredStop ||
        !this.deps.exchange.readFreshActivePosition
      ) {
        this.recordMicroAdmissionDenied({
          symbol: request.symbol,
          side: request.side,
          reason: 'MICRO_CONTEXTUAL_EXECUTION_CAPABILITIES_REQUIRED',
          decisionId: this.microDecisionId(request),
          admissionElapsedMs: Date.now() - request.requestedAt,
        });
        return false;
      }
      if (
        !config.contextualRisk ||
        request.strategyVersion !== 'MICRO' ||
        this.microBurstIdentity.strategyVersion !== 'MICRO' ||
        typeof request.diagnostics.episodeId !== 'string' ||
        !request.diagnostics.episodeId.trim() ||
        !hasMicroBurstLiveAuthority(
          this.microBurstIdentity,
          provenance.configHash,
          provenance.codeCommitSha,
        ) ||
        ![20, 30].includes(request.leverage) ||
        request.positionFraction !== config.contextualRisk.marginFraction
      ) {
        this.recordMicroAdmissionDenied({
          symbol: request.symbol,
          side: request.side,
          reason: 'MICRO_CONTEXTUAL_LIVE_IDENTITY_REQUIRED',
          decisionId: this.microDecisionId(request),
          admissionElapsedMs: Date.now() - request.requestedAt,
        });
        return false;
      }
      contextualPolicy = createMicroBurstTradePolicy(
        this.microBurstIdentity,
        config.contextualRisk,
        config.exitPolicy,
      );
    }
    if (
      !config.enabled ||
      config.mode !== 'LIVE' ||
      MICRO_BURST_LIVE_AUTHORITY_ENABLED !== true ||
      !hasMicroBurstLiveAuthority(
        this.microBurstIdentity,
        provenance.configHash,
        provenance.codeCommitSha,
      ) ||
      config.symbols[request.symbol]?.enabled !== true
    ) {
      this.recordMicroAdmissionDenied({
        symbol: request.symbol,
        side: request.side,
        reason: 'MICRO_BURST_LIVE_AUTHORITY_NOT_ENABLED',
        decisionId: this.microDecisionId(request),
        admissionElapsedMs: Date.now() - request.requestedAt,
        deployedCodeCommitSha: provenance.codeCommitSha,
        effectiveConfigHash: `sha256:${provenance.configHash}`,
        approvedConfigHash: this.microBurstIdentity.configHash,
        approvedCodeCommitSha: this.microBurstIdentity.codeCommitSha,
        configMatches: this.microBurstIdentity.configHash === `sha256:${provenance.configHash}`,
        codeMatches:
          this.microBurstIdentity.codeCommitSha.toLowerCase() ===
          provenance.codeCommitSha.toLowerCase(),
      });
      return false;
    }

    if (this.microBurstEntryInFlight || this.microBurstEntryInFlightSymbols.has(request.symbol)) {
      this.recordMicroAdmissionDenied({
        symbol: request.symbol,
        side: request.side,
        reason: 'MICRO_BURST_ENTRY_IN_FLIGHT',
        decisionId: this.microDecisionId(request),
        admissionElapsedMs: Date.now() - request.requestedAt,
      });
      return false;
    }
    const reservation = this.acquireSharedEntryReservation(request.symbol);
    if (!reservation.acquired) {
      this.recordMicroAdmissionDenied({
        symbol: request.symbol,
        side: request.side,
        reason: reservation.reason,
        decisionId: this.microDecisionId(request),
        admissionElapsedMs: Date.now() - request.requestedAt,
      });
      return false;
    }
    this.microBurstEntryInFlight = true;
    this.microBurstEntryInFlightSymbols.add(request.symbol);
    try {
      const symbolState = this.stateForSymbol(request.symbol);
      if (symbolState.get().microBurstPnlUnverified === true) {
        const sample = {
          symbol: request.symbol,
          side: request.side,
          reason: 'PREVIOUS_CLOSE_PNL_UNVERIFIED',
          decisionId: this.microDecisionId(request),
          admissionElapsedMs: Date.now() - request.requestedAt,
          quarantinedAt: symbolState.get().microBurstPnlUnverifiedAt,
        };
        this.microAdmissionDiagnostics.record('admission', sample.reason, sample);
        this.deps.logger.error('micro_burst_live_entry_denied', sample);
        this.notifyMicroEntryOutcome(sample, 'PRE_SEND_BLOCKED');
        return false;
      }
      if (this.hasPendingMicroSafety()) {
        this.recordMicroAdmissionDenied({
          symbol: request.symbol,
          side: request.side,
          reason: 'MICRO_SAFETY_RECONCILIATION_PENDING',
          decisionId: this.microDecisionId(request),
          admissionElapsedMs: Date.now() - request.requestedAt,
        });
        return false;
      }
      const hasOpenPosition = await this.deps.exchange.hasOpenPosition(request.symbol, 'ANY');
      const walletBalance = await this.deps.exchange.getUSDTBalance();
      const account = await this.readEntryAccountSnapshot(walletBalance);
      const dailyEquity = account.equityTotal ?? account.walletBalance ?? walletBalance;
      this.riskSession.initializeDailyStartBalance(dailyEquity, request.requestedAt);
      const dailyStartBalance = this.riskSession.snapshot().dailyStartBalance;
      const dayStart = Math.floor(request.requestedAt / 86_400_000) * 86_400_000;
      const outcomeReadStartedAt = performance.now();
      const verifiedOutcomes = await (this.deps.closedTradeOutcomeReader?.() ??
        readStrategyClosedTradeOutcomes(undefined, this.getTradingMode()));
      this.deps.logger.debug('micro_burst_entry_outcome_read_timing', {
        symbol: request.symbol,
        decisionId: this.microDecisionId(request),
        durationMs: Math.round(performance.now() - outcomeReadStartedAt),
        outcomeCount: verifiedOutcomes.length,
      });
      const botDailyPnlUsdt = verifiedOutcomes.reduce((total, outcome) => {
        const closedAt = Date.parse(outcome.closedAt);
        return Number.isFinite(closedAt) && closedAt >= dayStart ? total + outcome.pnlUsdt : total;
      }, 0);
      const dailyPnlPct =
        dailyStartBalance && dailyStartBalance > 0
          ? botDailyPnlUsdt / dailyStartBalance
          : undefined;
      this.riskSession.setDailyPnlPct(dailyPnlPct);
      const risk = this.riskSession.strategySnapshot('MICRO_BURST', request.requestedAt);
      const riskConfig = this.runtimeConfig.getRiskConfig();
      const liquidity = this.strategyRuntimeCoordinator.readLiquidityStatus(
        request.symbol,
        Date.now(),
        LIQUIDITY_STRESS_FRESHNESS_WINDOW_MS,
      );
      const safety = evaluateSharedEntrySafety({
        hasOpenPosition: symbolState.get().mode !== 'IDLE' || hasOpenPosition,
        tradesToday: risk.tradesToday,
        maxTradesPerDay: riskConfig.maxTradesPerDay,
        consecutiveLosses: this.deps.microNetLossLedger!.snapshot().consecutiveLosses,
        maxConsecutiveLosses: contextualPolicy.risk.maxConsecutiveNetLosses,
        timeSinceLastExitMs: this.riskSession.timeSinceLastExitMs(
          'MICRO_BURST',
          request.requestedAt,
        ),
        minCooldownMs: riskConfig.minCooldownMs,
        liquidityStress: liquidity?.stress ?? Number.POSITIVE_INFINITY,
        maxLiquidityStress: riskConfig.maxLiquidityStress,
        dailyPnlPct,
        dailyLossStopPct: riskConfig.dailyLossStopPct,
      });
      if (liquidity?.status !== 'FRESH' || !safety.allowed) {
        this.recordMicroAdmissionDenied({
          symbol: request.symbol,
          side: request.side,
          reason: liquidity?.status !== 'FRESH' ? 'LIQUIDITY_DATA_NOT_FRESH' : safety.reason,
          decisionId: this.microDecisionId(request),
          admissionElapsedMs: Date.now() - request.requestedAt,
        });
        return false;
      }

      const tradeId = generateStrategyTradeId('MICRO_BURST', request.symbol);
      const decisionId = this.microDecisionId(request);
      this.microAdmissionDiagnostics.record('admission', 'ALLOWED', {
        symbol: request.symbol,
        decisionId,
      });
      this.deps.logger.info('micro_burst_live_entry_admitted', {
        symbol: request.symbol,
        side: request.side,
        decisionId,
        tradeId,
      });
      const leverage = Math.min(request.leverage, contextualPolicy.config.maxLeverageHardCap);
      const execution = await this.sharedStrategyExecution.execute(
        createMicroBurstExecutionIntent({
          identity: this.microBurstIdentity,
          symbol: request.symbol,
          signalSnapshotAtMs: Number(request.diagnostics.signalSnapshotAtMs),
          inputFreshness: request.diagnostics.inputFreshness,
          side: request.side,
          leverage,
          positionFraction: request.positionFraction,
          stopInvalidationPrice: request.structuralStopPrice,
          targetPrice: request.destinationPrice,
          requestedAt: request.requestedAt,
          tradeId,
          signalId: request.signalId,
          contextualPolicy,
          episodeId: String(request.diagnostics.episodeId),
        }),
      );
      if (execution.status !== 'OPENED') {
        const executionMetadata = execution.metadata as Record<string, unknown>;
        if (
          executionMetadata.positionStillOpen === true ||
          typeof executionMetadata.emergencyCloseError === 'string'
        ) {
          symbolState.set({
            marketOpenAmbiguous: true,
            marketOpenClientOrderId: undefined,
          });
          if (executionMetadata.positionStillOpen === true) {
            // Preserve execution ownership even when emergency recovery fails.
            symbolState.set({
              mode: request.side === 'LONG' ? 'LONG_RIDE' : 'SHORT_RIDE',
              positionOwner: 'BOT',
              tradeOrigin: 'BOT',
              ownershipStatus: 'VERIFIED',
              eligibleForBotMetrics: false,
              metricsExclusionReason: 'ENTRY_RECOVERY_PENDING',
              lastStrategy: 'MICRO_BURST',
              lastTradeId: tradeId,
              ...{
                lastStrategyVersion: 'MICRO',
                lastConfigHash: this.microBurstIdentity.configHash,
                lastCodeCommitSha: this.microBurstIdentity.codeCommitSha,
                lastStrategyFreezeState: this.microBurstIdentity.freezeState,
                microBurstTradePolicy: contextualPolicy,
                microBurstEpisodeId: String(request.diagnostics.episodeId),
                microBurstEntrySubmittedAtMs: request.requestedAt,
                microBurstSettlement: undefined,
                microBurstStopCloseOrderIds: undefined,
                microBurstPnlUnverified: true,
              },
              lastOrderId:
                typeof executionMetadata.orderId === 'string'
                  ? executionMetadata.orderId
                  : undefined,
              lastSide: request.side,
              lastEntryPrice: Number(executionMetadata.entryPrice) || undefined,
              lastEntryQty: Number(executionMetadata.quantity) || undefined,
              lastEntryAt: request.requestedAt,
              lastLeverage: leverage,
              lastStopPrice: request.structuralStopPrice,
              microBurstStructuralStopPrice: request.structuralStopPrice,
              microBurstDestinationPrice: request.destinationPrice,
            });
          }
        }
        const positionStillOpen = executionMetadata.positionStillOpen === true;
        if (positionStillOpen) {
          this.deps.logger.warn('micro_burst_live_entry_protection_pending', {
            symbol: request.symbol,
            side: request.side,
            decisionId,
            tradeId,
            status: execution.status,
            reason: execution.reason,
            reasonDetail: executionMetadata.reasonDetail,
            admissionElapsedMs: Date.now() - request.requestedAt,
            failureStage: executionMetadata.failureStage,
            positionStillOpen: true,
            protectionPending: executionMetadata.protectionPending,
            orderId: executionMetadata.orderId,
            entryPrice: executionMetadata.entryPrice,
            quantity: executionMetadata.quantity,
          });
          this.notifyMicroEntryOutcome(
            {
              symbol: request.symbol,
              side: request.side,
              decisionId,
              reason: 'MICRO_ENTRY_PROTECTION_PENDING',
              admissionElapsedMs: Date.now() - request.requestedAt,
              orderState: 'OPEN',
              orderSent: true,
            },
            'PROTECTION_PENDING',
          );
          // The position is owned and blocked for recovery, but it is not a confirmed
          // entry until protection has been reconciled and the normal open path completes.
          return false;
        }
        this.deps.logger.warn('micro_burst_live_entry_not_opened', {
          symbol: request.symbol,
          side: request.side,
          decisionId,
          tradeId,
          status: execution.status,
          reason: execution.reason,
          reasonDetail: executionMetadata.reasonDetail,
          sizingReason: executionMetadata.sizingReason,
          wallet: executionMetadata.wallet,
          availableWallet: executionMetadata.availableWallet,
          requestedNotional: executionMetadata.requestedNotional,
          minNotional: executionMetadata.minNotional,
          admissionElapsedMs: Date.now() - request.requestedAt,
          failureStage: executionMetadata.failureStage,
          positionStillOpen,
          protectionPending: executionMetadata.protectionPending,
        });
        const admissionElapsedMs = Date.now() - request.requestedAt;
        if (admissionElapsedMs > 15_000)
          this.notifyMicroEntryOutcome(
            {
              symbol: request.symbol,
              side: request.side,
              decisionId,
              reason: 'MICRO_PREPARATION_PROLONGED',
              admissionElapsedMs,
              orderSent: false,
            },
            'PREPARATION_PROLONGED',
          );
        this.notifyMicroEntryOutcome(
          {
            symbol: request.symbol,
            side: request.side,
            decisionId,
            reason: execution.reason,
            reasonDetail: executionMetadata.reasonDetail,
            admissionElapsedMs,
            orderSent: executionMetadata.marketOpenTransportAttempted === true,
          },
          executionMetadata.marketOpenTransportAttempted === true
            ? 'SEND_OR_RECONCILIATION'
            : 'PRE_SEND_BLOCKED',
        );
        return false;
      }

      const metadata = execution.metadata as Record<string, unknown>;
      symbolState.set({
        mode: request.side === 'LONG' ? 'LONG_RIDE' : 'SHORT_RIDE',
        ...{
          microBurstTradePolicy: contextualPolicy,
          microBurstEpisodeId: String(request.diagnostics.episodeId),
          microBurstEntrySubmittedAtMs: request.requestedAt,
          microBurstSettlement: undefined,
          microBurstStopCloseOrderIds: undefined,
          microBurstStopMove: undefined,
          microBurstActiveStopKey: undefined,
          microBurstExitPolicyDigest: undefined,
        },
        positionOwner: 'BOT',
        tradeOrigin: 'BOT',
        ownershipStatus: 'VERIFIED',
        eligibleForBotMetrics: true,
        metricsExclusionReason: null,
        lastSide: request.side,
        lastEntryPrice: execution.entryPrice,
        lastLeverage: execution.leverage,
        lastActualLeverage: execution.leverage,
        lastRequestedLeverage: leverage,
        lastEntryAt: execution.openedAt,
        lastTradeId: tradeId,
        lastOrderId: execution.orderId,
        lastStrategy: 'MICRO_BURST',
        lastStrategyVersion: this.microBurstIdentity.strategyVersion,
        lastStrategyHash: this.microBurstIdentity.strategyHash,
        lastConfigHash: this.microBurstIdentity.configHash,
        lastCodeCommitSha: this.microBurstIdentity.codeCommitSha,
        lastStrategyFreezeState: this.microBurstIdentity.freezeState,
        lastEntryQty: execution.quantity,
        lastEntryMargin: this.finiteNumber(metadata.marginUsed)
          ? Number(metadata.marginUsed)
          : undefined,
        lastPositionFraction: execution.positionFraction,
        lastStopPrice: this.finiteNumber(metadata.stopPrice)
          ? Number(metadata.stopPrice)
          : request.structuralStopPrice,
        lastTakeProfitRoe: undefined,
        lastTrailingActivationRoe: undefined,
        lastTrailingCallbackRoe: undefined,
        lastMaxHoldMs: undefined,
        bracketsAttached: true,
        lastBracketStatus: 'OK',
        breakEvenArmed: false,
        breakEvenExecuted: false,
        peakRoe: 0,
        lowestRoe: 0,
        lastPeakPrice: execution.entryPrice,
        microBurstStructuralStopPrice: request.structuralStopPrice,
        microBurstDestinationPrice: request.destinationPrice,
        microBurstPeakPrice: execution.entryPrice,
        microBurstTroughPrice: execution.entryPrice,
        microBurstExitState: undefined,
        microBurstPnlUnverified: false,
        microBurstPnlUnverifiedAt: undefined,
      });
      {
        try {
          if (!symbolState.flush) throw new Error('MICRO_ENTRY_STATE_FLUSH_REQUIRED');
          await symbolState.flush();
        } catch (error) {
          symbolState.set({ microBurstPnlUnverified: true, microBurstPnlUnverifiedAt: Date.now() });
          throw error;
        }
      }
      this.riskSession.recordConfirmedOpen({
        strategyId: 'MICRO_BURST',
        openedAt: execution.openedAt,
      });
      await this.historyLogger.logTradeOpen({
        ...VERIFIED_BOT_TRADE_OWNERSHIP,
        trade_id: tradeId,
        portfolio_session_id: getPortfolioSessionId(),
        symbol: request.symbol,
        strategy: 'MICRO_BURST',
        strategy_version: this.microBurstIdentity.strategyVersion,
        strategy_hash: this.microBurstIdentity.strategyHash,
        config_hash: this.microBurstIdentity.configHash,
        code_commit_sha: this.microBurstIdentity.codeCommitSha,
        mode: 'MICRO_BURST_LIVE',
        side: request.side,
        opened_at: new Date(execution.openedAt).toISOString(),
        entry_price: execution.entryPrice,
        quantity: execution.quantity,
        leverage: execution.leverage,
        position_fraction: execution.positionFraction,
        margin_estimated: this.finiteNumber(metadata.marginUsed)
          ? Number(metadata.marginUsed)
          : undefined,
        notional_estimated: execution.entryPrice * execution.quantity,
        sl_price: this.finiteNumber(metadata.stopPrice)
          ? Number(metadata.stopPrice)
          : request.structuralStopPrice,
        brackets_confirmed: true,
        status: 'OPEN',
        metadata: {
          intelligentExit: true,
          trailingEnabled: false,
          destinationPrice: request.destinationPrice,
          decisionDiagnostics: request.diagnostics,
        },
      });
      void this.publishReconciledMicroBurstEntry(request, execution);
      this.deps.logger.warn('micro_burst_live_entry_opened', {
        symbol: request.symbol,
        side: request.side,
        decisionId,
        tradeId,
        leverage: execution.leverage,
        trailingEnabled: false,
      });
      return true;
    } finally {
      reservation.release();
      this.microBurstEntryInFlightSymbols.delete(request.symbol);
      this.microBurstEntryInFlight = false;
    }
  }

  private async publishReconciledMicroBurstEntry(
    request: MicroBurstLiveEntryRequest,
    execution: Extract<StrategyExecutionResult, { status: 'OPENED' }>,
  ): Promise<void> {
    const bus = this.deps.microBurstProspectiveExit;
    const clientOrderId = execution.metadata.clientOrderId;
    if (
      !bus ||
      this.runtimeConfig.getMicroBurstConfig().prospectiveValidation?.enabled !== true ||
      typeof clientOrderId !== 'string' ||
      !this.deps.exchange.readRecoverableEntryPosition
    )
      return;
    try {
      const reconciled = await this.deps.exchange.readRecoverableEntryPosition(
        request.symbol,
        clientOrderId,
        { side: request.side, quantity: execution.quantity, notBeforeMs: request.requestedAt },
      );
      if (
        !reconciled ||
        reconciled.orderId !== execution.orderId ||
        reconciled.fillIds.length === 0
      )
        return;
      const fills = (
        await this.deps.exchange.getRecentFills(request.symbol, request.requestedAt, 100)
      )
        .filter((fill) => fill.orderId === reconciled.orderId)
        .filter(
          (fill) => typeof fill.fillId === 'string' && reconciled.fillIds.includes(fill.fillId),
        )
        .map<ProspectiveRealFill>((fill, index) => ({
          fillId: fill.fillId!,
          orderId: fill.orderId,
          eventAtMs: fill.time,
          receivedAtMs: Date.now(),
          price: fill.price,
          quantity: fill.qty,
          feeBps: null,
          fundingBps: null,
          role: 'ENTRY',
        }));
      if (fills.length !== reconciled.fillIds.length) return;
      const identity: ProspectiveExitIdentity = {
        entryId: execution.tradeId,
        symbol: reconciled.symbol,
        side: reconciled.side,
        enteredAtMs: reconciled.filledAt,
        quantity: reconciled.position.qtyAbs,
        entryPrice: reconciled.position.entryPrice,
        strategyVersion: this.microBurstIdentity.strategyVersion,
        codeCommitSha: this.microBurstIdentity.codeCommitSha,
        configHash: this.microBurstIdentity.configHash ?? 'UNKNOWN',
        currentPolicyVersion: 'MICRO',
        candidatePolicyVersion: 'MICRO_OFFLINE_NO_TIME_CLOSE_V1',
        structuralInvalidationPrice: request.structuralStopPrice,
        destinationPrice: request.destinationPrice,
        leverage: execution.leverage,
      };
      bus.publishExecutedEntry(identity, fills);
    } catch (error) {
      this.deps.logger.warn('micro_burst_prospective_entry_reconciliation_failed', {
        symbol: request.symbol,
        tradeId: execution.tradeId,
        error: String(error),
      });
    }
  }

  private publishProspectiveObservation(
    symbol: string,
    entryId: string | undefined,
    side: 'LONG' | 'SHORT',
    quantity: number | undefined,
    context: MicroBurstExitContext,
    market: MicroBurstExitMarketSnapshot | null,
  ): void {
    const bus = this.deps.microBurstProspectiveExit;
    if (
      !bus ||
      this.runtimeConfig.getMicroBurstConfig().prospectiveValidation?.enabled !== true ||
      !entryId ||
      !Number.isFinite(quantity) ||
      !Number.isFinite(context.observedAtMs)
    )
      return;

    const observedAtMs = context.observedAtMs;
    if (typeof observedAtMs !== 'number' || !Number.isFinite(observedAtMs)) return;
    const book = this.strategyRuntimeCoordinator.readMicroBurstExecutionBook(symbol);
    const levels = side === 'LONG' ? (book?.bidDepth ?? []) : (book?.askDepth ?? []);
    let availableQuantity = 0;
    let levelsUsed = 0;
    for (const level of levels) {
      if (!Number.isFinite(level.qty) || level.qty < 0) break;
      availableQuantity += level.qty;
      levelsUsed++;
      if (availableQuantity >= quantity!) break;
    }
    const quantityCovered = book?.status === 'HEALTHY' && availableQuantity >= quantity!;
    const economics = context.executableEconomics;
    const observation: ProspectiveExitObservation = {
      eventAtMs: observedAtMs,
      receivedAtMs: Math.max(observedAtMs, book?.observedAtMs ?? observedAtMs),
      evaluatedAtMs: Date.now(),
      context,
      executionAssumptions: {
        roundTripCostBps: economics?.residualCostBps ?? null,
        feeBps: null,
        slippageBps: null,
        source: economics ? 'MICRO_EXIT_ECONOMICS' : 'UNAVAILABLE',
      },
      depth: book
        ? {
            status: book.status,
            observedAtMs: book.observedAtMs,
            requiredQuantity: quantity!,
            availableQuantity,
            levelsUsed,
            quantityCovered,
          }
        : null,
      inputProvenance: {
        btcAvailable: context.currentBtcContext !== null,
        flowAvailable: context.marketEvidence !== null,
        structureAvailable:
          Number.isFinite(context.structuralInvalidationPrice) &&
          Number.isFinite(context.destinationPrice),
        quality: {
          source: 'TRADING_SERVICE_CONSUMED_EXIT_CONTEXT',
          economicsAvailable: economics !== undefined,
          depthAvailable: book !== undefined,
        },
      },
      ...(quantityCovered && economics
        ? {}
        : {
            gap: {
              kind: economics ? 'DEPTH' : 'UNKNOWN',
              fromMs: observedAtMs,
              toMs: observedAtMs,
              reason: economics
                ? 'INSUFFICIENT_EXECUTABLE_DEPTH'
                : 'EXECUTABLE_ECONOMICS_UNAVAILABLE',
            },
          }),
    };
    bus.publishObservation(entryId, observation);
  }

  private microDecisionId(request: MicroBurstLiveEntryRequest): string | null {
    return typeof request.diagnostics?.decisionId === 'string'
      ? request.diagnostics.decisionId
      : null;
  }

  private microDecisionIdFromIntent(intent: { metadata?: Record<string, unknown> }): string | null {
    return typeof intent.metadata?.decisionId === 'string' ? intent.metadata.decisionId : null;
  }

  private microNetLossBlockedReason(): string | undefined {
    if (this.microSettlementTask) return 'MICRO_NET_SETTLEMENT_RECONCILING';
    const ledger = this.deps.microNetLossLedger;
    return ledger
      ? (ledger.snapshot().blockedReason ?? undefined)
      : 'MICRO_NET_LOSS_LEDGER_UNAVAILABLE';
  }

  private reconcileMicroNetSettlements(): Promise<void> {
    if (this.runtimeStopping || !this.deps.microNetLossLedger) return Promise.resolve();
    if (this.microSettlementTask) return this.microSettlementTask;
    const task = this.trackRuntimeTask(async () => {
      const ledger = this.deps.microNetLossLedger!;
      if (!ledger.snapshot().initialized) return;
      for (const [symbol, store] of this.symbolStateStores) {
        if (this.runtimeStopping) break;
        const state = store.get();
        let identity = state.microBurstSettlement;
        if (
          !identity &&
          state.mode === 'IDLE' &&
          state.positionOwner === 'BOT' &&
          isMicroBurstPolicy(state.lastStrategyVersion) &&
          state.microBurstStopCloseOrderIds?.length &&
          store.flush
        ) {
          const candidate = {
            tradeId: state.lastTradeId ?? '',
            episodeId: state.microBurstEpisodeId ?? '',
            symbol,
            side: state.lastSide!,
            policyVersion: 'MICRO' as const,
            configHash: state.lastConfigHash ?? '',
            codeCommitSha: state.lastCodeCommitSha ?? '',
            entryOrderId: state.lastOrderId ?? '',
            closeOrderIds: state.microBurstStopCloseOrderIds,
            quantity: state.lastEntryQty ?? NaN,
            openedAtMs: state.microBurstEntrySubmittedAtMs ?? NaN,
            closedAtMs: state.lastExitAt ?? NaN,
          };
          if (validMicroBurstSettlementIdentity(candidate)) {
            store.set({ microBurstSettlement: candidate });
            await store.flush();
            identity = candidate;
          }
        }
        if (identity) {
          this.deps.microBurstProspectiveExit?.publishRealPositionClosed(
            identity.tradeId,
            identity.closedAtMs,
          );
        }
        if (
          !identity ||
          state.microBurstPnlUnverified !== true ||
          state.mode !== 'IDLE' ||
          state.positionOwner !== 'BOT' ||
          !isMicroBurstStrategy(state.lastStrategy) ||
          !isMicroBurstPolicy(state.lastStrategyVersion) ||
          state.lastTradeId !== identity.tradeId ||
          state.lastOrderId !== identity.entryOrderId ||
          state.lastSide !== identity.side ||
          symbol !== identity.symbol ||
          state.lastEntryQty !== identity.quantity ||
          state.microBurstEntrySubmittedAtMs !== identity.openedAtMs ||
          state.microBurstEpisodeId !== identity.episodeId ||
          !validMicroBurstSettlementIdentity(identity) ||
          !isMicroBurstTradePolicy(state.microBurstTradePolicy, {
            strategyId: state.lastStrategy,
            strategyVersion: state.lastStrategyVersion,
            configHash: identity.configHash,
            codeCommitSha: identity.codeCommitSha,
          }) ||
          state.lastConfigHash !== identity.configHash ||
          state.lastCodeCommitSha !== identity.codeCommitSha ||
          !store.flush
        )
          continue;
        try {
          // The critical pending row precedes every exchange await, including failed reads.
          ledger.observe(identity);
          const evidence = await this.deps.exchange.readMicroBurstSettlement?.(identity);
          if (!evidence) continue;
          const result = ledger.observe(identity, evidence);
          const current = store.get();
          if (
            result.status !== 'VERIFIED' ||
            current.mode !== 'IDLE' ||
            current.positionOwner !== 'BOT' ||
            current.lastTradeId !== identity.tradeId ||
            current.lastOrderId !== identity.entryOrderId ||
            !isMicroBurstStrategy(current.lastStrategy) ||
            !isMicroBurstPolicy(current.lastStrategyVersion) ||
            current.lastSide !== identity.side ||
            current.lastConfigHash !== identity.configHash ||
            current.lastCodeCommitSha !== identity.codeCommitSha ||
            current.microBurstEpisodeId !== identity.episodeId ||
            current.microBurstTradePolicy !== state.microBurstTradePolicy ||
            JSON.stringify(current.microBurstSettlement) !== JSON.stringify(identity) ||
            ledger.snapshot().pendingSettlements !== 0
          )
            continue;
          store.set({ microBurstPnlUnverified: false, microBurstPnlUnverifiedAt: undefined });
          try {
            await store.flush();
          } catch (error) {
            if (store.get().lastTradeId === identity.tradeId)
              store.set({
                microBurstPnlUnverified: true,
                microBurstPnlUnverifiedAt: state.microBurstPnlUnverifiedAt,
              });
            throw error;
          }
          this.deps.logger.info('micro_burst_net_settlement_verified', {
            symbol,
            tradeId: identity.tradeId,
            netPnlUsdt: result.netPnlUsdt,
            halted: ledger.snapshot().halted,
          });
        } catch {
          // Accounting outages do not stop protection or replay any market mutation.
          this.deps.logger.error('micro_burst_net_settlement_pending', {
            symbol,
            tradeId: identity.tradeId,
          });
        }
      }
    }).finally(() => {
      this.microSettlementTask = undefined;
    });
    this.microSettlementTask = task;
    return task;
  }

  private recordMicroAdmissionDenied(sample: Record<string, unknown>): void {
    this.microAdmissionDiagnostics?.record('admission', String(sample.reason), sample);
    this.deps.logger.info('micro_burst_live_entry_denied', sample);
    this.notifyMicroEntryOutcome(sample, 'PRE_SEND_BLOCKED');
  }

  private notifyMicroEntryOutcome(sample: Record<string, unknown>, stage: string): void {
    const decisionId = typeof sample.decisionId === 'string' ? sample.decisionId : undefined;
    if (!decisionId) return;
    this.microEntryNotificationKeys ??= new Set<string>();
    const key = `${decisionId}:${stage}`;
    if (this.microEntryNotificationKeys.has(key)) return;
    const symbol = typeof sample.symbol === 'string' ? sample.symbol : 'UNKNOWN';
    const side = typeof sample.side === 'string' ? sample.side : 'UNKNOWN';
    const reason = String(sample.reasonDetail ?? sample.reason ?? 'UNKNOWN');
    const elapsed = Number(sample.admissionElapsedMs);
    const elapsedText = Number.isFinite(elapsed) ? `${Math.round(elapsed / 1000)} s` : 'N/D';
    const orderState =
      sample.orderState === 'OPEN'
        ? 'posición abierta, protección pendiente'
        : sample.orderState === 'PENDING'
          ? 'estado pendiente'
          : sample.orderSent === true
            ? 'resultado incierto'
            : 'no enviada';
    this.microEntryNotificationKeys.add(key);
    const message =
      `${sample.orderState === 'OPEN' ? '⚠️ Micro: protección pendiente' : '⚠️ Micro: entrada bloqueada'}\n${symbol} · ${side}\n` +
      `Motivo: ${reason}\nEtapa: ${stage}\nTiempo transcurrido: ${elapsedText}\n` +
      `Orden: ${orderState}\nDecisionId: ${decisionId}`;
    void this.sendMicroEntryNotification(message, { symbol, side, decisionId, stage, key });
  }

  private async sendMicroEntryNotification(
    message: string,
    context: { symbol: string; side: string; decisionId: string; stage: string; key: string },
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.deps.notifier.sendMessage(message);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
    this.microEntryNotificationKeys.delete(context.key);
    this.deps.logger.warn('micro_entry_telegram_failed', {
      symbol: context.symbol,
      side: context.side,
      decisionId: context.decisionId,
      stage: context.stage,
      attempts: 3,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
  }

  private acquireSharedEntryReservation(symbol: string): SharedEntryReservationResult {
    if (!this.sharedEntryReservation) return { acquired: true, symbol, release: () => undefined };
    return this.sharedEntryReservation.tryAcquire(symbol);
  }

  private hasPendingMicroSafety(): boolean {
    if (this.microSettlementTask) return true;
    const stores = new Set<StateStore>(this.symbolStateStores?.values() ?? []);
    if (this.deps?.state) {
      stores.add(this.deps.state);
      for (const symbol of this.config?.symbols ?? []) stores.add(this.stateForSymbol(symbol));
    }
    return [...stores].some((store) => {
      const state = store.get();
      return (
        state.microProtectionBlocked === true ||
        state.microBurstStopMove !== undefined ||
        state.microStopSubmission !== undefined ||
        state.microStopUncertainty !== undefined ||
        state.microBurstPnlUnverified === true
      );
    });
  }

  private strategyIdentityForState(botState: BotState): StrategyIdentity | null {
    const ownership = resolveStrategyOwnership(botState);
    if (ownership.status === 'OWNED' && ownership.strategyId === 'MICRO_BURST') {
      return this.microBurstIdentity;
    }
    return null;
  }

  private async managePositionByOwner(
    symbol: string,
    botState: BotState,
    symbolState: StateStore,
  ): Promise<void> {
    const ownership = resolveStrategyOwnership(botState);
    if (ownership.status === 'EXTERNAL' || ownership.status === 'LEGACY_RETIRED') {
      // Manual/external positions and positions left by retired strategies keep
      // generic protective mechanics only (brackets, break-even, trailing).
      await this.positionLifecycleCore.manage(externalLifecyclePolicy(), {
        symbol,
        botState,
        symbolState,
      });
      return;
    }

    const identity = this.strategyIdentityForState(botState);
    if (!identity) {
      this.deps.logger.error('strategy_position_ownership_recovery_required', {
        symbol,
        tradeId: botState.lastTradeId,
        ownership,
      });
      return;
    }

    let managementContext: Record<string, unknown> = { symbol, botState, symbolState };
    if (identity.strategyId === 'MICRO_BURST') {
      const prospectiveEnabled =
        this.runtimeConfig?.getMicroBurstConfig?.().prospectiveValidation?.enabled === true;
      const expected = { ...botState };
      const sameManagedPosition = () => {
        const current = symbolState.get();
        return (
          [
            'lastTradeId',
            'lastOrderId',
            'lastSide',
            'lastStrategy',
            'positionOwner',
            'mode',
            'lastEntryAt',
            'lastEntryQty',
            'lastEntryPrice',
            'ownershipStatus',
          ] as const
        ).every((key) => current[key] === expected[key]);
      };
      if (this.deps.closeCoordinator?.blocksPosition(symbol, botState.lastTradeId)) {
        await this.deps.closeCoordinator.reconcile(
          (s) => this.stateForSymbol(s),
          this.positionProtection,
        );
        return;
      }
      let recoveryRequired = false;
      try {
        const protection = await this.positionProtection.superviseMicroStop(
          symbol,
          botState,
          symbolState,
        );
        if (this.deps.closeCoordinator && !sameManagedPosition()) return;
        if (protection.status === 'MISSING') {
          symbolState.set({ microProtectionBlocked: true });
          const reconciled = await this.positionProtection.reconcileMissingMicroPosition(
            symbol,
            symbolState,
          );
          this.deps.logger.warn('micro_position_missing_during_supervision', {
            symbol,
            tradeId: botState.lastTradeId,
            reason: reconciled ? 'MICRO_FLAT_ACCOUNTING_PENDING' : 'MICRO_FLAT_NOT_CONFIRMED',
          });
          return;
        } else if (protection.status === 'PROTECTED') {
          // Stop evidence does not resolve an ambiguous entry or unverified PnL.
          symbolState.set({
            microProtectionBlocked: false,
            microStopSubmission: undefined,
            bracketsAttached: true,
          });
          await symbolState.flush?.();
        } else if (protection.status !== 'RECOVERY_REQUIRED') {
          symbolState.set({ microProtectionBlocked: true, bracketsAttached: false });
          await symbolState.flush?.();
          this.deps.logger.warn('micro_stop_supervision_unknown', {
            symbol,
            tradeId: botState.lastTradeId,
            status: protection.status,
            reason: protection.reason,
          });
          await this.notifyError(symbol, 'MICRO STOP SUPERVISION UNKNOWN', protection.reason);
          return;
        } else {
          recoveryRequired = true;
          throw new Error(protection.reason ?? 'MICRO_STOP_RECOVERY_REQUIRED');
        }
      } catch (error) {
        if (this.deps.closeCoordinator && !sameManagedPosition()) return;
        symbolState.set({ microProtectionBlocked: true, bracketsAttached: false });
        this.deps.logger.error('micro_stop_recovery_pending', {
          symbol,
          tradeId: botState.lastTradeId,
          error: String(error),
        });
        // Read, persistence and reconciliation failures are not proof that an
        // emergency market close is required. Only the explicit verdict is.
        if (!recoveryRequired) {
          await this.notifyError(symbol, 'MICRO PROTECTION UNKNOWN', error);
          return;
        }
        try {
          if (botState.lastSide) {
            if (this.deps.closeCoordinator) {
              await this.deps.closeCoordinator.closeManaged(
                symbol,
                symbolState,
                this.positionProtection,
                botState,
              );
              await this.notifyError(symbol, 'MICRO STOP RECOVERY', error);
              return;
            }
            const position = await this.deps.exchange.readActivePosition(symbol, botState.lastSide);
            if (position) {
              await this.deps.exchange.closeSideMarketSafe(
                symbol,
                botState.lastSide,
                position.qtyAbs,
                position.sideMode,
                'MICRO_STOP_RECOVERY_FAILED',
              );
            }
            if (await this.positionProtection.reconcileMissingMicroPosition(symbol, symbolState)) {
              this.deps.logger.warn('micro_stop_recovery_emergency_close_confirmed', {
                symbol,
                tradeId: botState.lastTradeId,
              });
            }
          }
        } catch (recoveryError) {
          this.deps.logger.error('micro_stop_recovery_emergency_close_failed', {
            symbol,
            tradeId: botState.lastTradeId,
            error: String(recoveryError),
          });
        }
        await this.notifyError(symbol, 'MICRO STOP RECOVERY', error);
        return;
      }
      const market = this.strategyRuntimeCoordinator.readMicroBurstExitMarket(
        symbol,
        botState.lastEntryAt,
      );
      const side = botState.lastSide;
      const entryPrice = botState.lastEntryPrice;
      const structuralStop = botState.microBurstStructuralStopPrice ?? botState.lastStopPrice;
      const destination = botState.microBurstDestinationPrice;
      if (isMicroBurstPolicy(botState.lastStrategyVersion)) {
        const stored = {
          ...identity,
          strategyVersion: botState.lastStrategyVersion,
          configHash: botState.lastConfigHash,
          codeCommitSha: botState.lastCodeCommitSha ?? '',
        };
        const policy = botState.microBurstTradePolicy;
        if (
          !isMicroBurstTradePolicy(policy, stored) ||
          !side ||
          !entryPrice ||
          !structuralStop ||
          !destination
        ) {
          await this.positionManagerRouter.route(identity, { symbol, botState, symbolState });
          return;
        }
        let economics: ReturnType<typeof microBurstExecutableExitEconomics> = null;
        try {
          const position = await this.deps.exchange.readFreshActivePosition?.(symbol, side);
          if (
            position &&
            position.qtyAbs === botState.lastEntryQty &&
            botState.lastOrderId &&
            botState.microBurstEntrySubmittedAtMs !== undefined
          ) {
            const costs = await this.deps.exchange.readMicroBurstExitCosts?.(
              symbol,
              botState.lastOrderId,
              position.qtyAbs,
              botState.microBurstEntrySubmittedAtMs,
            );
            const now = Date.now();
            if (
              costs &&
              costs.observedAtMs <= now &&
              now - costs.observedAtMs <= policy.config.exitIntelligenceMaxObservationGapMs &&
              market?.volatilityBps !== undefined
            ) {
              economics = microBurstExecutableExitEconomics(
                {
                  book: this.strategyRuntimeCoordinator.readMicroBurstExecutionBook(symbol),
                  side,
                  quantity: position.qtyAbs,
                  observedAtMs: now,
                  costObservedAtMs: costs.observedAtMs,
                  costSource: 'BINANCE_RECONCILED_EXIT_COSTS',
                  residualCostBps: Math.max(
                    costs.residualCostBps,
                    policy.config.exitEstimatedRoundTripCostBps,
                  ),
                  volatilityBps: market.volatilityBps,
                },
                policy.config,
              );
            }
          }
        } catch {
          /* Missing economics advance the independent blind clock, not fabricated MFE. */
        }
        const nextConfirmedObstacle =
          economics &&
          (side === 'LONG'
            ? economics.exitPrice >= destination
            : economics.exitPrice <= destination)
            ? await readMicroBurstNextObstacle(
                this.deps.exchange,
                symbol,
                side,
                destination,
                policy.config,
                Date.now(),
              )
            : undefined;
        const now = Date.now();
        const price = economics?.exitPrice ?? NaN;
        const priceReturn =
          side === 'LONG' ? (price - entryPrice) / entryPrice : (entryPrice - price) / entryPrice;
        const exitContext: MicroBurstExitContext = {
          currentPrice: price,
          entryPrice,
          priceReturn,
          unrealizedRoe: priceReturn * (botState.lastLeverage ?? NaN),
          peakPrice: entryPrice,
          troughPrice: entryPrice,
          structuralInvalidationPrice: structuralStop,
          destinationPrice: destination,
          currentStopPrice: botState.lastStopPrice ?? null,
          timeInTradeMs: now - (botState.lastEntryAt ?? NaN),
          observedAtMs: now,
          momentumDecayFlag: false,
          anomalyExitFlag: false,
          currentBookPressure: market?.currentBookPressure ?? null,
          currentBtcContext: market?.currentBtcContext ?? null,
          marketEvidence: market?.marketEvidence ?? null,
          leverage: botState.lastLeverage ?? NaN,
          executableEconomics: economics ?? undefined,
          nextConfirmedObstacle,
        };
        const observationContext = exitContext;
        this.publishProspectiveObservation(
          symbol,
          botState.lastTradeId,
          side,
          botState.lastEntryQty,
          observationContext,
          market,
        );
        await this.positionManagerRouter.route(identity, {
          symbol,
          botState: symbolState.get(),
          symbolState,
          strategyMode: 'LIVE',
          side,
          exitContext,
        } as any);
        return;
      }
      if (
        !market ||
        !side ||
        !entryPrice ||
        !structuralStop ||
        !destination ||
        market.observedAtMs < (botState.lastEntryAt ?? 0)
      ) {
        this.deps.logger.warn('micro_burst_live_exit_context_unavailable', {
          symbol,
          tradeId: botState.lastTradeId,
        });
        if (this.runtimeConfig.getMicroBurstConfig().exitPolicy?.contextualPolicyVersion) {
          // Missing market context supplies only deadline evidence, never an invented price.
          await this.positionManagerRouter.route(identity, { symbol, botState, symbolState });
        }
        return;
      }
      const peakPrice = Math.max(botState.microBurstPeakPrice ?? entryPrice, market.currentPrice);
      const troughPrice = Math.min(
        botState.microBurstTroughPrice ?? entryPrice,
        market.currentPrice,
      );
      const leverage = botState.lastActualLeverage ?? botState.lastLeverage ?? 1;
      const priceReturn =
        side === 'LONG'
          ? (market.currentPrice - entryPrice) / entryPrice
          : (entryPrice - market.currentPrice) / entryPrice;
      symbolState.set({
        microBurstPeakPrice: peakPrice,
        microBurstTroughPrice: troughPrice,
        peakRoe: Math.max(botState.peakRoe ?? 0, priceReturn * leverage),
        lowestRoe: Math.min(botState.lowestRoe ?? 0, priceReturn * leverage),
      });
      managementContext = {
        symbol,
        botState: symbolState.get(),
        symbolState,
        strategyMode: 'LIVE',
        side,
        exitContext: {
          unrealizedRoe: priceReturn * leverage,
          priceReturn,
          currentPrice: market.currentPrice,
          entryPrice,
          peakPrice,
          troughPrice,
          structuralInvalidationPrice: structuralStop,
          destinationPrice: destination,
          currentStopPrice: botState.lastStopPrice ?? null,
          timeInTradeMs: Math.max(0, market.observedAtMs - (botState.lastEntryAt ?? 0)),
          observedAtMs: market.observedAtMs,
          momentumDecayFlag: false,
          anomalyExitFlag: false,
          currentBookPressure: market.currentBookPressure,
          currentBtcContext: market.currentBtcContext,
          marketEvidence: market.marketEvidence,
          leverage,
        },
      };
      this.publishProspectiveObservation(
        symbol,
        botState.lastTradeId,
        side,
        botState.lastEntryQty,
        managementContext.exitContext as MicroBurstExitContext,
        market,
      );
    }

    const routed = await this.positionManagerRouter.route(identity, managementContext as any);
    if (routed.status === 'RECOVERY_REQUIRED') {
      this.deps.logger.error('strategy_position_manager_recovery_required', {
        symbol,
        tradeId: botState.lastTradeId,
        strategyId: identity.strategyId,
        reason: routed.reason,
      });
      return;
    }
  }

  private strategyIdentity(strategy: HistoryStrategy): HistoryProvenance {
    if (strategy === 'MICRO_BURST') return this.microBurstIdentity;
    // Retired strategies have no live identity; history keeps their persisted provenance.
    return { strategyVersion: 'LEGACY', codeCommitSha: '' };
  }

  private strategyForSymbol(symbol: string, tradeId?: string): HistoryStrategy {
    const stateStrategy = this.stateForSymbol(symbol).get().lastStrategy;
    if (tradeId?.startsWith('MICRO-BURST-') || isMicroBurstStrategy(stateStrategy)) {
      return 'MICRO_BURST';
    }
    return stateStrategy ?? 'MICRO_BURST';
  }

  private async logTradeEvent(
    symbol: string,
    event: string,
    input: HistoryTradeEventInput = {},
  ): Promise<void> {
    await this.strategyHistory.logTradeEvent(symbol, event, input);
  }

  private async logAccountSnapshot(input: HistoryAccountSnapshotInput = {}): Promise<void> {
    await this.strategyHistory.logAccountSnapshot(input);
  }

  private async notifyExit(
    symbol: string,
    side: Side,
    reason: string,
    botState: BotState,
    exit?: { exitPrice?: number; finalRoe?: number; pnl?: number; pnlEstimated?: boolean },
  ): Promise<void> {
    const { exchange, notifier, logger } = this.deps;
    if (!this.isVerifiedBotOwnedState(botState)) {
      logger.warn('excluded_position_close_not_recorded', {
        symbol,
        side,
        reason,
        tradeId: botState.lastTradeId,
        ownershipStatus: botState.ownershipStatus ?? 'UNKNOWN',
        exclusionReason: botState.metricsExclusionReason ?? 'UNVERIFIED_OWNERSHIP',
        metricsUpdated: false,
      });
      return;
    }
    const entryPrice = botState.lastEntryPrice || 0;
    const leverage =
      botState.lastLeverage ||
      botState.lastActualLeverage ||
      this.runtimeConfig.getProtectionConfig().leverage;
    const exitPrice = exit?.exitPrice ?? (await exchange.getMarkPrice(symbol));
    const finalRoe =
      exit?.finalRoe ?? this.calculateRoe(side, entryPrice || exitPrice, exitPrice, leverage);
    const pnl = exit?.pnl;
    const durationMs = Date.now() - (botState.lastEntryAt || Date.now());
    const durationHrs = (durationMs / 3600000).toFixed(2);
    const exitType = describeExit({
      reason,
      pnl,
      botState,
      side,
      exitPrice,
      computeBracketPrice: (exitSide, entry, roe, leverage, type) =>
        this.positionProtection.bracketPrice(exitSide, entry, roe, leverage, type),
    });
    const margin = this.entryMargin(botState);
    const pnlStr = pnl === undefined ? 'UNKNOWN (exact close unavailable)' : formatSignedUsd(pnl);
    const closeStrategy: HistoryStrategy = isMicroBurstStrategy(botState.lastStrategy)
      ? 'MICRO_BURST'
      : this.strategyForSymbol(symbol, botState.lastTradeId);
    const closeIdentity = this.strategyIdentity(closeStrategy);
    const tradeId =
      botState.lastTradeId ??
      generateStrategyTradeId(closeStrategy, symbol, new Date(botState.lastEntryAt ?? Date.now()));
    const durationMinutes = durationMs / 60000;

    await this.historyLogger.logTradeClose({
      ...VERIFIED_BOT_TRADE_OWNERSHIP,
      trade_id: tradeId,
      portfolio_session_id: getPortfolioSessionId(),
      symbol,
      strategy: closeStrategy,
      strategy_version: botState.lastStrategyVersion ?? closeIdentity.strategyVersion,
      strategy_hash: botState.lastStrategyHash ?? closeIdentity.strategyHash,
      config_hash: botState.lastConfigHash ?? closeIdentity.configHash,
      code_commit_sha: botState.lastCodeCommitSha ?? closeIdentity.codeCommitSha,
      mode: this.getTradingMode(),
      side,
      opened_at: botState.lastEntryAt ? new Date(botState.lastEntryAt).toISOString() : undefined,
      closed_at: new Date().toISOString(),
      entry_price: entryPrice || undefined,
      exit_price: exitPrice,
      quantity: botState.lastEntryQty,
      leverage,
      position_fraction: botState.lastPositionFraction,
      exit_reason: reason,
      pnl_usdt: pnl,
      roe: finalRoe,
      fees_estimated: botState.lastCommissionEstimate,
      duration_minutes: durationMinutes,
      mfe_roe: botState.peakRoe,
      mae_roe: botState.lowestRoe,
      max_drawdown_roe: botState.lowestRoe,
      status: 'CLOSED',
      metadata: {
        estimated: pnl === undefined,
        pnl_status:
          pnl === undefined
            ? 'UNKNOWN_EXACT_CLOSE_UNAVAILABLE'
            : exit?.pnlEstimated
              ? 'ESTIMATED_FROM_MARK_PRICE'
              : 'EXACT_SUPPLIED',
        mark_price_close_reference: true,
        exit_type: exitType.canonicalExitType,
        canonical_exit_type: exitType.canonicalExitType,
        display_exit_label: exitType.displayExitLabel,
        reason_detail: exitType.reason,
        exit_reason_label_mismatch: exitType.labelMismatch,
        mismatch_reason: exitType.mismatchReason,
      },
    });
    const closedAt = Date.now();
    if (closeStrategy === 'MICRO_BURST' && pnl !== undefined && exit?.pnlEstimated !== true) {
      this.riskSession.recordStrategyClose({
        strategyId: closeStrategy,
        symbol,
        tradeId,
        pnlUsdt: pnl,
        closedAt,
        reason,
      });
    }
    if (pnl !== undefined && exit?.pnlEstimated !== true && this.deps.strategyLossStateRegistry) {
      const lossStrategyId =
        botState.positionOwner === 'EXTERNAL' ||
        botState.tradeOrigin === 'MANUAL_EXTERNAL' ||
        tradeId.startsWith('MANUAL-')
          ? 'MANUAL'
          : closeStrategy;
      if (lossStrategyId === 'MANUAL' || lossStrategyId === 'MICRO_BURST') {
        await this.deps.strategyLossStateRegistry.record(lossStrategyId, this.getTradingMode(), {
          tradeId,
          closedAt: new Date().toISOString(),
          pnlUsdt: pnl,
        });
        logger.info('strategy_loss_streak_updated', {
          symbol,
          tradeId,
          strategyId: lossStrategyId,
          consecutiveLosses: this.deps.strategyLossStateRegistry.trackerValue(lossStrategyId),
        });
      }
    }
    const currentBalance = await exchange.getUSDTBalance();
    await this.logTradeEvent(symbol, 'TRADE_CLOSED', {
      tradeId,
      price: exitPrice,
      roe: finalRoe,
      reason,
      metadata: {
        pnl,
        pnlStatus: pnl === undefined ? 'UNKNOWN_EXACT_CLOSE_UNAVAILABLE' : 'EXACT_SUPPLIED',
        exitType: exitType.canonicalExitType,
        canonicalExitType: exitType.canonicalExitType,
        displayExitLabel: exitType.displayExitLabel,
        exitReasonLabelMismatch: exitType.labelMismatch,
        mismatchReason: exitType.mismatchReason,
      },
    });
    await this.logAccountSnapshot({
      symbol,
      walletBalance: currentBalance,
      availableBalance: currentBalance,
      unrealizedPnl: 0,
      positionOpen: false,
      side,
      entryPrice,
      markPrice: exitPrice,
      roe: finalRoe,
      marginUsed: margin,
      quantity: botState.lastEntryQty,
      leverage,
      metadata: { event: 'trade_close', tradeId, exitReason: reason },
    });

    await notifier.sendMessage(
      `${exitType.emoji} **${exitType.title}**\n` +
        `${symbol} | ${side}\n` +
        `Entrada: $${entryPrice.toFixed(2)} → Salida: $${exitPrice.toFixed(2)}\n` +
        `ROE Final: **${formatRoe(finalRoe)}**\n` +
        `PnL: **${pnlStr}**\n` +
        `Margen: **$${margin.toFixed(2)} USDT**\n` +
        `Duración: ${durationHrs}h\n` +
        `MFE Pico: ${formatRoe(botState.peakRoe || 0)}\n` +
        `MAE: ${formatRoe(botState.lowestRoe || 0)}\n` +
        `Balance: **$${currentBalance.toFixed(2)}**\n` +
        `Razón: ${exitType.reason}`,
    );
    logger.info('📱 [TELEGRAM_REPORT] EXIT SENT', {
      message: `${exitType.emoji} **${exitType.title}** PnL: ${pnlStr} ROE: ${formatRoe(finalRoe)}`,
    });
  }

  private async readEntryAccountSnapshot(walletFallback?: number): Promise<USDTAccountSnapshot> {
    const reader = this.deps.exchange.getUSDTAccountSnapshot;
    if (typeof reader !== 'function') {
      return walletFallback !== undefined ? { walletBalance: walletFallback } : {};
    }

    try {
      const snapshot = await reader.call(this.deps.exchange);
      return {
        walletBalance: this.finiteOrUndefined(snapshot.walletBalance) ?? walletFallback,
        availableBalance: this.finiteOrUndefined(snapshot.availableBalance),
        unrealizedPnlTotal: this.finiteOrUndefined(snapshot.unrealizedPnlTotal),
        equityTotal: this.finiteOrUndefined(snapshot.equityTotal),
      };
    } catch (error) {
      this.deps.logger.warn('entry_account_snapshot_unavailable', { error: String(error) });
      return walletFallback !== undefined ? { walletBalance: walletFallback } : {};
    }
  }

  private finiteOrUndefined(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  private calculateRoe(
    side: Side,
    entryPrice: number,
    markPrice: number,
    leverage: number,
  ): number {
    if (entryPrice <= 0 || leverage <= 0) return 0;
    return side === 'SHORT'
      ? ((entryPrice - markPrice) / entryPrice) * leverage
      : ((markPrice - entryPrice) / entryPrice) * leverage;
  }

  private entryMargin(botState: BotState): number {
    if (typeof botState.lastEntryMargin === 'number' && Number.isFinite(botState.lastEntryMargin)) {
      return botState.lastEntryMargin;
    }
    if (botState.lastEntryPrice && botState.lastEntryQty && botState.lastLeverage) {
      return (botState.lastEntryPrice * botState.lastEntryQty) / botState.lastLeverage;
    }
    return 0;
  }

  private pnlFromRoe(margin: number, roe: number): number {
    if (!Number.isFinite(margin) || !Number.isFinite(roe)) return 0;
    return margin * roe;
  }

  private async notifyError(symbol: string, type: string, error: unknown): Promise<void> {
    const now = Date.now();
    const errorKey = `${symbol}:${type}`;
    if (this.lastErrorTime[errorKey] && now - this.lastErrorTime[errorKey] < 3600000) return;
    this.lastErrorTime[errorKey] = now;
    try {
      await this.deps.notifier.sendMessage(
        `🚨 **${type}**\nSymbol: ${symbol}\nError: \`${String(error).slice(0, 150)}\``,
      );
    } catch (e) {
      this.deps.logger.error('Failed to notify error', { error: String(e) });
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
