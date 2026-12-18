/**
 * BotRuntime: the process lifecycle of the bot (portfolio strategies only).
 *
 * start(): exchange session (server clock) before any signed call, account summary and
 * open positions (external positions are reported, never adopted), the startup notice,
 * then every daily portfolio strategy. It resolves only when the runtime stops, and a
 * heartbeat timer keeps the process alive (the portfolio schedulers' timers are unref'd).
 * stop(): stop the portfolios (each cancels and awaits its run in flight), then the
 * exchange session. Idempotent.
 */
import type { Logger } from '../observability/Logger';
import type {
  ExchangeAccountReadPort,
  ExchangeSessionPort,
  OpenPositionSummary,
  USDTAccountSnapshot,
} from '../exchange/Exchange';
import { readStartupIdentity, type StartupIdentity } from './StartupIdentity';
import type { PortfolioStrategyRuntime } from './DailyPortfolioScheduler';
import type { StartupStatus } from './StartupReport';

export const RUNTIME_HEARTBEAT_MS = 10_000;

export interface RuntimeSnapshot {
  isRunning: boolean;
  /** Snapshots of the daily portfolio strategies, by name. */
  portfolioStrategies: Record<string, Record<string, unknown>>;
}

export interface RuntimeProgress {
  readonly pid: number;
  readonly startedAtMs: number;
  readonly status: 'CONSTRUCTED' | 'STARTING' | 'RUNNING' | 'STOPPING' | 'STOPPED' | 'FAILED';
  readonly startupPhase: string;
  readonly startupPhaseAtMs: number;
  readonly startupError?: string;
  readonly lastHeartbeatAtMs?: number;
}

export interface BotRuntimeDeps {
  exchange: ExchangeAccountReadPort & ExchangeSessionPort;
  logger: Logger;
  /** Daily portfolio strategies: started after boot, stopped first. */
  portfolioStrategies?: readonly PortfolioStrategyRuntime[];
  /**
   * Symbols whose positions a strategy of this process manages (the trend live book);
   * any other open position is external.
   */
  managedSymbols?: readonly string[];
  /** Account reads are local (keyless shadow): there are no real positions to look at. */
  keyless?: boolean;
  reportStartup: (status: StartupStatus) => Promise<void>;
  heartbeatMs?: number;
}

export class BotRuntime {
  private isRunning = false;
  private stopping = false;
  private startupTask?: Promise<void>;
  private stopTask?: Promise<void>;
  private heartbeat: NodeJS.Timeout | null = null;
  private releaseStart: (() => void) | null = null;
  private readonly stopped = new Promise<void>((resolve) => (this.releaseStart = resolve));
  private progress: RuntimeProgress = {
    pid: process.pid,
    startedAtMs: Date.now(),
    status: 'CONSTRUCTED',
    startupPhase: 'CONSTRUCTED',
    startupPhaseAtMs: Date.now(),
  };

  constructor(private readonly deps: BotRuntimeDeps) {}

  /** Boots the runtime; resolves when it stops (rejects if the boot fails). */
  async start(): Promise<void> {
    if (this.stopping) throw new Error('RUNTIME_STOPPING');
    this.markProgress('STARTING', 'START_REQUESTED');
    this.startupTask ??= Promise.resolve().then(() => this.initialize());
    try {
      await this.startupTask;
    } catch (error) {
      this.progress = { ...this.progress, status: 'FAILED', startupError: String(error) };
      throw error;
    }
    await this.stopped;
  }

  stop(): Promise<void> {
    this.stopTask ??= this.shutdown();
    return this.stopTask;
  }

  private async shutdown(): Promise<void> {
    const { deps } = this;
    this.stopping = true;
    this.isRunning = false;
    this.markProgress('STOPPING', 'STOP_REQUESTED');
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    // Initialization may still be starting a portfolio.
    await this.startupTask?.catch(() => undefined);
    const failures: unknown[] = [];
    for (const portfolio of deps.portfolioStrategies ?? [])
      await portfolio.stop().catch((error) => failures.push(error));
    await Promise.resolve(deps.exchange.stopSession?.()).catch((error) => failures.push(error));
    deps.logger.info('runtime_stopped', { failures: failures.length });
    this.markProgress(failures.length ? 'FAILED' : 'STOPPED', 'STOPPED');
    this.releaseStart?.();
    if (failures.length) throw new AggregateError(failures, 'RUNTIME_SHUTDOWN_FAILED');
  }

  getRuntimeSnapshot(): RuntimeSnapshot {
    return { isRunning: this.isRunning, portfolioStrategies: this.portfolioSnapshots() };
  }

  /** Lifecycle progress (cheap; `GET /health` liveness). */
  getRuntimeProgress(): RuntimeProgress {
    return this.progress;
  }

  /** `GET /diagnostics/runtime` and the health probe. */
  getDiagnostics(): Record<string, unknown> {
    return { runtimeProgress: this.progress, portfolioStrategies: this.portfolioSnapshots() };
  }

  private portfolioSnapshots(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const portfolio of this.deps.portfolioStrategies ?? [])
      out[portfolio.name] = portfolio.snapshot();
    return out;
  }

  private async initialize(): Promise<void> {
    const { deps } = this;
    this.markProgress('STARTING', 'EXCHANGE_SESSION');
    // Server clock before any signed call.
    await deps.exchange.startSession?.();
    if (this.stopping) return;
    this.markProgress('STARTING', 'EXCHANGE_BOOTSTRAP');
    const identity: StartupIdentity = readStartupIdentity();
    deps.logger.info('runtime_boot', { ...identity });
    const account = await this.readAccount();
    const externalPositions = await this.readExternalPositions();
    await deps.reportStartup({ identity, account, externalPositions });
    if (this.stopping) return;
    this.isRunning = true;
    for (const portfolio of deps.portfolioStrategies ?? []) {
      deps.logger.info('portfolio_strategy_started', {
        strategy: portfolio.name,
        mode: portfolio.mode,
      });
      portfolio.start();
    }
    this.heartbeat = setInterval(() => {
      this.progress = { ...this.progress, lastHeartbeatAtMs: Date.now() };
    }, deps.heartbeatMs ?? RUNTIME_HEARTBEAT_MS);
    this.markProgress('RUNNING', 'RUNNING');
  }

  private async readAccount(): Promise<USDTAccountSnapshot> {
    const { exchange, logger } = this.deps;
    try {
      const snapshot = exchange.getUSDTAccountSnapshot
        ? await exchange.getUSDTAccountSnapshot()
        : { walletBalance: await exchange.getUSDTBalance() };
      const pick = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) ? value : undefined;
      return {
        walletBalance: pick(snapshot.walletBalance),
        availableBalance: pick(snapshot.availableBalance),
        unrealizedPnlTotal: pick(snapshot.unrealizedPnlTotal),
        equityTotal: pick(snapshot.equityTotal),
      };
    } catch (error) {
      logger.warn('startup_account_snapshot_unavailable', { error: String(error) });
      return {};
    }
  }

  /**
   * Open positions outside the books this process manages. The bot neither adopts nor
   * protects them (docs/decisions/0009-archive-micro-burst.md): it only says so.
   */
  private async readExternalPositions(): Promise<OpenPositionSummary[]> {
    const { exchange, logger } = this.deps;
    if (this.deps.keyless || !exchange.readOpenPositions) return [];
    let positions: OpenPositionSummary[];
    try {
      positions = await exchange.readOpenPositions();
    } catch (error) {
      logger.warn('startup_open_positions_unavailable', { error: String(error) });
      return [];
    }
    const managed = new Set(this.deps.managedSymbols ?? []);
    const external = positions.filter((position) => !managed.has(position.symbol));
    logger.info('startup_open_positions', {
      count: positions.length,
      managed: positions.length - external.length,
      external: external.length,
    });
    if (external.length)
      logger.warn('external_positions_unmanaged', {
        positions: external,
        effect: 'not adopted, no stop from the bot',
      });
    return external;
  }

  private markProgress(status: RuntimeProgress['status'], startupPhase: string): void {
    this.progress = { ...this.progress, status, startupPhase, startupPhaseAtMs: Date.now() };
  }
}
