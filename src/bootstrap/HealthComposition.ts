import path from 'node:path';
import type { BotConfig } from '../config/schema';
import { cappedStrategyMode } from '../config/views';
import type { RuntimePaths } from '../config/paths';
import type { Logger } from '../observability/Logger';
import { AlertMonitor, type AlertThresholds } from '../observability/AlertMonitor';
import { BootHistory } from '../observability/BootHistory';
import {
  evaluateReadiness,
  type ClockHealthInput,
  type ReadinessThresholds,
} from '../observability/HealthChecks';
import { directorySizeBytes, HealthProbe, type HealthProbeFs } from '../observability/HealthProbe';
import type { HealthResponse } from '../observability/MarketDataDiagnosticsServer';
import type { TradingRuntimeProgress } from '../runtime/BotRuntime';

const MB = 1_048_576;

export interface HealthCompositionInput {
  readonly config: Pick<BotConfig, 'alerts' | 'universe' | 'bot' | 'strategies'>;
  readonly paths: RuntimePaths;
  readonly logger: Logger;
  /** Exchange adapter; its `clock.health()` (ServerClock) is read when present. */
  readonly exchange: object;
  readonly runtime: {
    getMarketDataDiagnostics(): Record<string, unknown>;
    getRuntimeProgress(): TradingRuntimeProgress;
  };
  /** Telegram delivery for alerts, or null when Telegram is disabled/unconfigured. */
  readonly telegram: { sendAlert(message: string): Promise<void> } | null;
  readonly fs?: HealthProbeFs;
  readonly now?: () => number;
}

export function readinessThresholds(alerts: BotConfig['alerts']): ReadinessThresholds {
  return {
    marketDataMaxAgeMs: alerts.ready_market_data_max_age_ms,
    loopStalledMs: alerts.loop_stalled_ms,
    clockMaxOffsetMs: alerts.clock_max_offset_ms,
    clockSyncMaxAgeMs: alerts.clock_sync_max_age_ms,
    diskMinFreeBytes: alerts.disk_min_free_mb * MB,
  };
}

export function alertThresholds(alerts: BotConfig['alerts']): AlertThresholds {
  return {
    marketDataStaleMs: alerts.market_data_stale_ms,
    wsDisconnectedMs: alerts.ws_disconnected_ms,
    loopStalledMs: alerts.loop_stalled_ms,
    clockMaxOffsetMs: alerts.clock_max_offset_ms,
    clockSyncMaxAgeMs: alerts.clock_sync_max_age_ms,
    diskMinFreeBytes: alerts.disk_min_free_mb * MB,
    diskMaxUsedFraction: alerts.disk_max_used_pct,
    restartMaxBoots: alerts.restart_max_boots,
    restartWindowMs: alerts.restart_window_ms,
  };
}

/** Duck-typed read of the adapter's ServerClock (absent on offline/test exchanges). */
function exchangeClock(exchange: object): ClockHealthInput | undefined {
  const clock = (exchange as { clock?: { health?: () => ClockHealthInput } }).clock;
  return typeof clock?.health === 'function' ? clock.health() : undefined;
}

/**
 * Health probe, `/health` + `/ready` handlers and the AlertMonitor. Nothing touches
 * the disk until `recordBoot()` / `start()` are called from main.
 */
export function composeHealth(input: HealthCompositionInput) {
  const { config, paths, logger, runtime } = input;
  const alerts = config.alerts;
  const now = input.now ?? Date.now;
  const probe = new HealthProbe({
    symbols: config.universe.symbols,
    diagnostics: () => runtime.getMarketDataDiagnostics(),
    microBurstActive:
      cappedStrategyMode(config.bot.mode, config.strategies.micro_burst.mode) !== 'off',
    clock: () => exchangeClock(input.exchange),
    // Journals live in <data_dir>/runtime; created by the journals at startup.
    storage: [
      { label: 'journals', path: path.join(paths.dataDir, 'runtime') },
      { label: 'logs', path: paths.logsDir },
    ],
    fs: input.fs,
    now,
  });
  const bootHistory = BootHistory.inDataDir(paths.dataDir, logger);
  const monitor = new AlertMonitor({
    collect: () => probe.collect(),
    thresholds: alertThresholds(alerts),
    directories: [
      { label: 'data_dir', path: paths.dataDir, maxBytes: alerts.data_dir_max_mb * MB },
      { label: 'logs_dir', path: paths.logsDir, maxBytes: alerts.logs_dir_max_mb * MB },
    ],
    directorySize: (directory) => directorySizeBytes(directory),
    directorySizeIntervalMs: alerts.dir_size_check_interval_ms,
    recentBoots: (nowMs) => bootHistory.bootsWithin(nowMs, alerts.restart_window_ms),
    checkIntervalMs: alerts.check_interval_ms,
    repeatAfterMs: alerts.repeat_after_ms,
    notifyRecovery: alerts.notify_recovery,
    logger,
    send: alerts.telegram && input.telegram ? (text) => input.telegram!.sendAlert(text) : undefined,
    label: `${config.bot.environment}/${config.bot.mode}`,
    now,
  });
  const thresholds = readinessThresholds(alerts);

  const liveness = (): HealthResponse => {
    const progress = runtime.getRuntimeProgress();
    const failed = progress.status === 'FAILED';
    return {
      httpStatus: failed ? 503 : 200,
      body: {
        status: failed ? 'failed' : 'ok',
        pid: progress.pid,
        uptimeMs: now() - progress.startedAtMs,
        runtimeStatus: progress.status,
        startupPhase: progress.startupPhase,
        ...(progress.startupError ? { startupError: progress.startupError } : {}),
      },
    };
  };

  const readiness = async (): Promise<HealthResponse> => {
    const inputs = await probe.collect();
    const report = evaluateReadiness(inputs, thresholds);
    return {
      httpStatus: report.ready ? 200 : 503,
      body: {
        status: report.ready ? 'ready' : 'not_ready',
        ready: report.ready,
        timestamp: new Date(inputs.nowMs).toISOString(),
        checks: report.checks,
        activeAlerts: alerts.enabled ? monitor.activeAlerts() : [],
      },
    };
  };

  return {
    probe,
    monitor,
    liveness,
    readiness,
    /**
     * Persists this boot in <data_dir>/boot-history.json (restart-loop detection). Returns
     * the time since the previous retained boot (≥ 24 h of history), or undefined when
     * this is the first one: the startup notice says "reiniciado" instead of "iniciado".
     */
    recordBoot: (): number | undefined => {
      const retainMs = Math.max(alerts.restart_window_ms, 86_400_000);
      const at = now();
      const boots = bootHistory.record(at, retainMs);
      logger.info('boot_recorded', {
        bootsInWindow: bootHistory.bootsWithin(at, alerts.restart_window_ms),
        windowMs: alerts.restart_window_ms,
        retainedBoots: boots.length,
      });
      const previous = boots.filter((bootAt) => bootAt < at).at(-1);
      return previous === undefined ? undefined : at - previous;
    },
    start: () => {
      if (alerts.enabled) monitor.start();
    },
    stop: () => monitor.stop(),
  };
}

export type HealthComposition = ReturnType<typeof composeHealth>;
