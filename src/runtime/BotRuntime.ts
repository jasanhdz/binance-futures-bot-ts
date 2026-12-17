/**
 * BotRuntime: the process lifecycle of the trading bot.
 *
 * start(): durable journals start and reconcile (close → entry → stop) before
 * anything reads the exchange, positions are attached to per-symbol state, net
 * settlements are reconciled, then the strategy producers and the supervision
 * loop start. stop(): close admission, stop producers, drain every runtime task,
 * flush state and sinks, then close the journals and the ledger, in that order.
 * A watchdog re-runs journal/settlement reconciliation and exits the process if
 * supervision stops making progress.
 */
import type { Logger } from '../observability/Logger';
import type {
  ExchangeSessionPort,
  TradingExchangePort,
  USDTAccountSnapshot,
} from '../exchange/Exchange';
import type { TradingSettings } from '../config/TradingSettings';
import type { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import type { MicroBurstNetLossLedger } from '../persistence/MicroBurstNetLossLedger';
import type { DurableEntryCoordinator } from '../execution/DurableEntryCoordinator';
import type { DurableStopCoordinator } from '../execution/DurableStopCoordinator';
import type { DurableCloseCoordinator } from '../execution/DurableCloseCoordinator';
import type { PositionProtectionService } from '../positions/PositionProtectionService';
import type { PositionRecoveryService } from '../positions/PositionRecoveryService';
import type { SettlementReconciler } from '../positions/SettlementReconciler';
import type { StrategyRiskSessionService } from '../risk/StrategyRiskSessionService';
import type { MicroBurstRuntimeReadiness } from '../strategies/micro-burst/application/MicroBurstRuntime';
import { LIQUIDITY_STRESS_INPUT_VERSION } from '../market-data/LiquidityVoidDetector';
import { readStartupIdentity, type StartupIdentity } from './StartupIdentity';
import { RuntimeShutdown, RuntimeShutdownError } from './RuntimeShutdown';
import type { RuntimeTasks } from './RuntimeTasks';
import type { SupervisionLoop } from './SupervisionLoop';
import type { StrategyRuntimeCoordinator } from './StrategyRuntimeCoordinator';
import type { PortfolioStrategyRuntime } from './DailyPortfolioScheduler';

export const LIQUIDITY_STRESS_FRESHNESS_WINDOW_MS = 30_000;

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
  /** Snapshots of the daily portfolio strategies (trend-ensemble paper state), by name. */
  portfolioStrategies: Record<string, Record<string, unknown>>;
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

interface Drainable {
  drain(): Promise<unknown>;
  health?(): unknown;
}

export interface BotRuntimeDeps {
  exchange: TradingExchangePort & ExchangeSessionPort;
  logger: Logger;
  settings: Pick<TradingSettings, 'getMicroBurstConfig' | 'getMicroBurstProvenance'>;
  symbols: readonly string[];
  tradingMode: string;
  coordinators: {
    entry: DurableEntryCoordinator;
    stop: DurableStopCoordinator;
    close: DurableCloseCoordinator;
  };
  ledger?: MicroBurstNetLossLedger;
  states: SymbolStateRegistry;
  tasks: RuntimeTasks;
  loop: Pick<SupervisionLoop, 'run' | 'stop' | 'health'>;
  settlement: Pick<SettlementReconciler, 'reconcile' | 'blockedReason' | 'hasPendingSafety'>;
  strategyRuntime: Pick<
    StrategyRuntimeCoordinator,
    'start' | 'stop' | 'readLiquidityStatus' | 'getMicroBurstReadiness' | 'getMarketDataDiagnostics'
  >;
  protection: PositionProtectionService;
  recovery: Pick<
    PositionRecoveryService,
    'migrateLegacyGlobalStateToFirstLiveSymbol' | 'attachOpenExchangePositionsToSymbolState'
  >;
  riskSession: Pick<StrategyRiskSessionService, 'restore' | 'snapshot'>;
  heartbeat: () => void;
  reportStartup: (input: {
    identity: StartupIdentity;
    symbols: string[];
    walletBalance: number | null;
    account: USDTAccountSnapshot;
  }) => Promise<void>;
  sinks: {
    decisions: Drainable;
    snapshots: Drainable;
    telemetry: Drainable;
    telemetryBus: { health(): unknown };
    exitObservation: { close(): Promise<unknown> };
  };
  /** Daily portfolio strategies (trend-ensemble shadow): started after boot, stopped first. */
  portfolioStrategies?: readonly PortfolioStrategyRuntime[];
  /** Disk-budget sweep of the observational sinks: started after boot, stopped on shutdown. */
  retention?: { start(): void; stop(): Promise<void> };
  watchdogIntervalMs?: number;
  deadlockAfterMs?: number;
  exitProcess?: (code: number) => void;
}

export class BotRuntime {
  private isRunning = false;
  private readonly shutdown = new RuntimeShutdown();
  private startupTask?: Promise<void>;
  private loopTask?: Promise<void>;
  private watchdog: NodeJS.Timeout | null = null;
  private deadlockShutdownStarted = false;
  private progress: TradingRuntimeProgress = {
    pid: process.pid,
    startedAtMs: Date.now(),
    status: 'CONSTRUCTED',
    startupPhase: 'CONSTRUCTED',
    startupPhaseAtMs: Date.now(),
    loopTicks: 0,
  };

  constructor(private readonly deps: BotRuntimeDeps) {
    // Journals must reconcile before any entry is admitted.
    deps.tasks.acceptingEntries = false;
  }

  /** Called by the supervision loop at every tick. */
  recordLoopTick(): void {
    this.progress = {
      ...this.progress,
      lastLoopTickAtMs: Date.now(),
      lastLoopCompletedAtMs: this.progress.lastLoopTickAtMs,
      loopTicks: this.progress.loopTicks + 1,
    };
    if (this.progress.startupPhase === 'LOOP_STARTING') this.markProgress('RUNNING', 'LOOP_READY');
  }

  async start(startLoop = true): Promise<void> {
    if (this.deps.tasks.stopping) throw new Error('RUNTIME_STOPPING');
    this.markProgress('STARTING', 'START_REQUESTED');
    if (!this.startupTask) {
      this.deps.tasks.acceptingEntries = false;
      // Publish before initialization callbacks so a reentrant stop can await startup.
      this.startupTask = Promise.resolve().then(() => this.initialize());
    }
    try {
      await this.startupTask;
    } catch (error) {
      this.progress = { ...this.progress, status: 'FAILED', startupError: String(error) };
      throw error;
    }
    if (startLoop && !this.deps.tasks.stopping) {
      this.markProgress('RUNNING', 'LOOP_STARTING');
      this.progress = { ...this.progress, loopStartedAtMs: Date.now() };
      this.loopTask ??= Promise.resolve().then(() => this.deps.loop.run());
      await this.loopTask;
    }
  }

  stop(): Promise<void> {
    const { deps } = this;
    return this.shutdown.stop({
      closeAdmission: () => {
        this.isRunning = false;
        deps.tasks.acceptingEntries = false;
        deps.tasks.stopping = true;
        deps.loop.stop();
        if (this.watchdog) clearInterval(this.watchdog);
        deps.logger.info('trading_runtime_stopped');
      },
      stopProducers: async () => {
        // Initialization may still be adopting/protecting positions or starting a producer.
        await this.startupTask?.catch(() => undefined);
        for (const portfolio of deps.portfolioStrategies ?? []) await portfolio.stop();
        await deps.strategyRuntime.stop();
        await deps.exchange.stopSession?.();
        await deps.retention?.stop();
      },
      activeTasks: () => deps.tasks.snapshot(),
      flushResources: () => [
        ...deps.states.allStores().map((store) => () => store.flush?.()),
        () => deps.sinks.decisions.drain(),
        () => deps.sinks.snapshots.drain(),
        () => deps.sinks.telemetry.drain(),
        () => deps.sinks.exitObservation.close(),
      ],
      closeMutations: async () => {
        const failures: unknown[] = [];
        // Preserve order: stop recovery can still be used while entry work drains.
        for (const closable of [
          deps.coordinators.entry,
          deps.coordinators.close,
          deps.coordinators.stop,
          deps.ledger,
        ]) {
          try {
            await closable?.close();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) throw new RuntimeShutdownError(failures);
      },
    });
  }

  getRuntimeSnapshot(): RuntimeSnapshot {
    const { deps } = this;
    const risk = deps.riskSession.snapshot();
    const stress: RuntimeSnapshot['liquidityStressBySymbol'] = {};
    const status: RuntimeSnapshot['liquidityStressStatusBySymbol'] = {};
    const age: RuntimeSnapshot['liquidityStressAgeMsBySymbol'] = {};
    const version: RuntimeSnapshot['liquidityStressInputVersionBySymbol'] = {};
    const now = Date.now();
    for (const symbol of deps.symbols) {
      const reading = deps.strategyRuntime.readLiquidityStatus(
        symbol,
        now,
        LIQUIDITY_STRESS_FRESHNESS_WINDOW_MS,
      );
      if (!reading) continue;
      stress[symbol] = reading.stress;
      status[symbol] = reading.status;
      age[symbol] = reading.receiveAgeMs;
      version[symbol] = reading.inputVersion ?? LIQUIDITY_STRESS_INPUT_VERSION;
    }
    const micro = deps.settings.getMicroBurstConfig();
    return {
      tradingMode: deps.tradingMode,
      isRunning: this.isRunning,
      entryMutationBlockedReason: deps.coordinators.entry.blockedReason(),
      entryPreparationTiming: deps.coordinators.entry.getTimingHealth(),
      stopMutationBlockedReason: deps.coordinators.stop.blockedReason(),
      closeMutationBlockedReason: deps.coordinators.close.blockedReason(),
      tradesToday: risk.tradesToday,
      consecutiveLosses: risk.consecutiveLosses,
      dailyStartBalance: risk.dailyStartBalance,
      dailyPnlPct: risk.dailyPnlPct,
      lastTradeDayReset: risk.lastTradeDayReset,
      liquidityStressBySymbol: stress,
      liquidityStressStatusBySymbol: status,
      liquidityStressAgeMsBySymbol: age,
      liquidityStressInputVersionBySymbol: version,
      microBurstReadiness: deps.strategyRuntime.getMicroBurstReadiness(),
      microBurst: { enabled: micro.enabled, mode: micro.mode },
      portfolioStrategies: this.portfolioSnapshots(),
    };
  }

  /** Lifecycle progress (cheap; `GET /health` liveness). */
  getRuntimeProgress(): TradingRuntimeProgress {
    return this.progress;
  }

  private portfolioSnapshots(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const portfolio of this.deps.portfolioStrategies ?? [])
      out[portfolio.name] = portfolio.snapshot();
    return out;
  }

  getMicroBurstReadiness(): MicroBurstRuntimeReadiness | null {
    return this.deps.strategyRuntime.getMicroBurstReadiness();
  }

  getMarketDataDiagnostics(): Record<string, unknown> {
    const { sinks } = this.deps;
    return {
      runtimeProgress: this.progress,
      supervision: this.deps.loop.health(),
      ...this.deps.strategyRuntime.getMarketDataDiagnostics(),
      blackBoxStorage: {
        decisions: sinks.decisions.health?.(),
        snapshots: sinks.snapshots.health?.(),
        telemetry: sinks.telemetry.health?.(),
        observation: sinks.telemetryBus.health(),
      },
      portfolioStrategies: this.portfolioSnapshots(),
    };
  }

  private async initialize(): Promise<void> {
    const { deps } = this;
    const { coordinators, tasks } = deps;
    const stateFor = (symbol: string) => deps.states.forSymbol(symbol);
    const phase = async (name: string, step: () => Promise<unknown> | unknown) => {
      if (tasks.stopping) return false;
      this.markProgress('STARTING', name);
      await step();
      return !tasks.stopping;
    };
    tasks.acceptingEntries = false;
    // Server clock (and, in live mode, account pre-warm + user-data stream) before any signed call.
    if (!(await phase('EXCHANGE_SESSION', () => deps.exchange.startSession?.(deps.symbols))))
      return;
    if (!(await phase('STOP_COORDINATOR_STARTING', () => coordinators.stop.start()))) return;
    if (!(await phase('CLOSE_COORDINATOR_STARTING', () => coordinators.close.start()))) return;
    if (
      !(await phase('CLOSE_RECONCILIATION', () =>
        coordinators.close.reconcile(stateFor, deps.protection),
      ))
    )
      return;
    if (!(await phase('ENTRY_COORDINATOR_STARTING', () => coordinators.entry.start()))) return;
    if (!(await phase('STOP_RECONCILIATION', () => coordinators.stop.reconcileClosed(stateFor))))
      return;
    deps.retention?.start();
    this.markProgress('STARTING', 'EXCHANGE_BOOTSTRAP');
    const identity = readStartupIdentity();
    deps.logger.info('runtime_boot', { ...identity });
    let walletBalance: number | null = null;
    try {
      walletBalance = await deps.exchange.getUSDTBalance();
    } catch (error) {
      deps.logger.warn('startup_wallet_balance_unavailable', { error });
    }
    const account = await this.readAccount(walletBalance ?? undefined);
    await deps.riskSession.restore();
    const symbols = [...deps.symbols];
    await deps.recovery.migrateLegacyGlobalStateToFirstLiveSymbol();
    await deps.recovery.attachOpenExchangePositionsToSymbolState();
    await deps.reportStartup({ identity, symbols, walletBalance, account });
    // Existing-position protection needs candles even without entry producers.
    for (const symbol of symbols) deps.exchange.subscribeToCandles(symbol);

    if (
      !(await phase('MICRO_SETTLEMENT_RECONCILIATION', async () => {
        await deps.ledger?.ready();
        if (!tasks.stopping) await deps.settlement.reconcile();
      }))
    )
      return;
    this.isRunning = true;
    tasks.acceptingEntries = true;

    const micro = deps.settings.getMicroBurstConfig();
    const provenance = deps.settings.getMicroBurstProvenance(micro);
    deps.logger.info('micro_burst_policy_selected', {
      strategy: 'MICRO_BURST',
      policy: 'MICRO',
      mode: micro.mode,
      risk: micro.contextualRisk,
      scoreIsProbability: false,
      codeCommitSha: provenance.codeCommitSha,
      configHash: provenance.configHash,
      ledgerBlockedReason: deps.settlement.blockedReason() ?? null,
      pendingSafety: deps.settlement.hasPendingSafety(),
    });
    await deps.strategyRuntime.start({
      symbols,
      microBurstConfig: micro,
      loadMicroBurstProvenance:
        micro.enabled && micro.mode !== 'OFF'
          ? () => deps.settings.getMicroBurstProvenance(micro)
          : undefined,
    });
    if (tasks.stopping) return;
    for (const portfolio of deps.portfolioStrategies ?? []) {
      deps.logger.info('portfolio_strategy_started', {
        strategy: portfolio.name,
        mode: portfolio.mode,
      });
      portfolio.start();
    }
    this.markProgress('RUNNING', 'LOOP_READY');
    this.startWatchdog();
  }

  private startWatchdog(): void {
    const { deps } = this;
    const deadlockAfterMs = deps.deadlockAfterMs ?? 180_000;
    this.watchdog = setInterval(() => {
      deps.heartbeat();
      void deps.coordinators.entry.reconcile();
      void deps.coordinators.close.reconcile((s) => deps.states.forSymbol(s), deps.protection);
      void deps.coordinators.stop.reconcileClosed((s) => deps.states.forSymbol(s));
      void deps.settlement.reconcile();
      const health = deps.loop.health();
      const now = Date.now();
      const stalled =
        (health.lastTickAtMs !== undefined && now - health.lastTickAtMs > deadlockAfterMs) ||
        (health.oldestInFlightStartedAtMs !== undefined &&
          now - health.oldestInFlightStartedAtMs > deadlockAfterMs);
      if (this.isRunning && !this.deadlockShutdownStarted && stalled) {
        this.deadlockShutdownStarted = true;
        deps.logger.error('system_deadlock_detected', { supervision: health });
        const exit = deps.exitProcess ?? ((code: number) => process.exit(code));
        void this.stop().then(
          () => exit(1),
          (error) => {
            deps.logger.error('system_deadlock_shutdown_failed', { error: String(error) });
            exit(1);
          },
        );
      }
    }, deps.watchdogIntervalMs ?? 10_000);
    this.watchdog.unref?.();
  }

  private async readAccount(walletFallback?: number): Promise<USDTAccountSnapshot> {
    const reader = this.deps.exchange.getUSDTAccountSnapshot;
    const fallback = walletFallback !== undefined ? { walletBalance: walletFallback } : {};
    if (typeof reader !== 'function') return fallback;
    try {
      const snapshot = await reader.call(this.deps.exchange);
      const pick = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) ? value : undefined;
      return {
        walletBalance: pick(snapshot.walletBalance) ?? walletFallback,
        availableBalance: pick(snapshot.availableBalance),
        unrealizedPnlTotal: pick(snapshot.unrealizedPnlTotal),
        equityTotal: pick(snapshot.equityTotal),
      };
    } catch (error) {
      this.deps.logger.warn('entry_account_snapshot_unavailable', { error: String(error) });
      return fallback;
    }
  }

  private markProgress(status: TradingRuntimeProgress['status'], startupPhase: string): void {
    this.progress = { ...this.progress, status, startupPhase, startupPhaseAtMs: Date.now() };
  }
}
