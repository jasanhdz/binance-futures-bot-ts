/**
 * Periodic health alerts (`alerts.*`).
 *
 * Every `check_interval_ms` it collects a HealthInputs snapshot (same source as
 * `GET /ready`), adds directory sizes and the boot counter, and derives the active
 * alert conditions. Each condition has a stable key; a new key is logged
 * (`health_alert_raised`, warn) and sent once, re-sent while still active every
 * `repeat_after_ms`, and reported as resolved when it clears. The log line is
 * `warn`, not `error`: `error` lines are already forwarded to Telegram by the
 * logger, and the alert sends its own deduplicated message.
 */
import { esDuration, esPct } from '../shared/spanishFormat';
import type { Logger } from './Logger';
import { clockProblem, lastLoopActivityMs, type HealthInputs } from './HealthChecks';

export interface AlertThresholds {
  readonly marketDataStaleMs: number;
  readonly wsDisconnectedMs: number;
  readonly loopStalledMs: number;
  readonly clockMaxOffsetMs: number;
  readonly clockSyncMaxAgeMs: number;
  readonly diskMinFreeBytes: number;
  /** 0..1 fraction of the filesystem in use. */
  readonly diskMaxUsedFraction: number;
  readonly restartMaxBoots: number;
  readonly restartWindowMs: number;
}

export interface AlertCondition {
  /** Stable identity used for deduplication (e.g. MARKET_DATA_STALE:BTCUSDT). */
  readonly key: string;
  readonly message: string;
  readonly detail?: Record<string, unknown>;
}

export interface DirectorySize {
  readonly label: string;
  readonly path: string;
  readonly bytes: number;
  readonly maxBytes: number;
}

export interface AlertEvaluationContext {
  /** When each subscribed symbol's streams were first seen not open (cleared when open). */
  readonly disconnectedSinceMs: ReadonlyMap<string, number>;
  readonly directorySizes: readonly DirectorySize[];
  /** Boots inside `restartWindowMs`, this one included. */
  readonly recentBoots: number;
}

const MB = 1_048_576;
const DAY_MS = 86_400_000;
/**
 * A daily portfolio processes bar D after D+1 00:00 UTC + its delay (<= 6 h) and retries
 * until the next close, so its last processed bar is normally 1-2 days old. Older than 3
 * days means at least one daily rebalance was missed.
 */
export const PORTFOLIO_STALE_AFTER_MS = 3 * DAY_MS;

/** Pure: the alert conditions active in `inputs`. */
export function evaluateAlertConditions(
  inputs: HealthInputs,
  context: AlertEvaluationContext,
  thresholds: AlertThresholds,
): AlertCondition[] {
  const { nowMs, runtime } = inputs;
  const alerts: AlertCondition[] = [];
  const running = runtime.status === 'RUNNING';
  if (running) {
    const loopAt = lastLoopActivityMs(runtime);
    if (loopAt !== undefined && nowMs - loopAt > thresholds.loopStalledMs)
      alerts.push({
        key: 'LOOP_STALLED',
        message: `Bucle de supervisión sin tick desde hace ${seconds(nowMs - loopAt)}`,
        detail: { lastTickAgeMs: nowMs - loopAt },
      });
    // Before any data arrives, staleness counts from the loop start.
    const dataSince = runtime.loopStartedAtMs ?? runtime.startedAtMs;
    for (const symbol of inputs.marketData.symbols) {
      if (!symbol.subscribed) continue;
      const ageMs = symbol.dataAgeMs ?? nowMs - dataSince;
      if (ageMs > thresholds.marketDataStaleMs)
        alerts.push({
          key: `MARKET_DATA_STALE:${symbol.symbol}`,
          message: `${symbol.symbol}: sin datos de mercado desde hace ${seconds(ageMs)}`,
          detail: { dataAgeMs: symbol.dataAgeMs ?? null },
        });
    }
  }
  for (const portfolio of inputs.portfolios ?? []) {
    if (portfolio.disabledReason) {
      alerts.push({
        key: `PORTFOLIO_DISABLED:${portfolio.name}`,
        message: `${portfolio.name}: desactivada (${portfolio.disabledReason})`,
        detail: { reason: portfolio.disabledReason },
      });
      continue;
    }
    const dayAt = portfolio.lastProcessedDayMs;
    if (running && dayAt !== undefined && nowMs - dayAt > PORTFOLIO_STALE_AFTER_MS)
      alerts.push({
        key: `PORTFOLIO_STALE:${portfolio.name}`,
        message: `${portfolio.name}: último día procesado ${new Date(dayAt).toISOString().slice(0, 10)} (hace ${seconds(nowMs - dayAt)}, última ejecución ${portfolio.lastRunStatus ?? 'ninguna'})`,
        detail: {
          lastProcessedDayAgeMs: nowMs - dayAt,
          lastRunStatus: portfolio.lastRunStatus ?? null,
        },
      });
  }
  for (const [symbol, since] of context.disconnectedSinceMs) {
    if (nowMs - since > thresholds.wsDisconnectedMs)
      alerts.push({
        key: `WS_DISCONNECTED:${symbol}`,
        message: `${symbol}: WebSocket de mercado cerrado desde hace ${seconds(nowMs - since)}`,
        detail: { disconnectedForMs: nowMs - since },
      });
  }

  const clock = inputs.clock;
  if (clock) {
    const problem = clockProblem(nowMs, clock, thresholds);
    // A first sync gets the same grace as a stale one before it alerts.
    const inGrace =
      problem === 'CLOCK_NOT_SYNCED' && nowMs - runtime.startedAtMs <= thresholds.clockSyncMaxAgeMs;
    if (problem && !inGrace)
      alerts.push({
        key: problem,
        message:
          problem === 'CLOCK_OFFSET_TOO_LARGE'
            ? `El reloj local difiere ${Math.round(clock.offsetMs)} ms de la hora de Binance (máx. ${thresholds.clockMaxOffsetMs} ms)`
            : problem === 'CLOCK_SYNC_STALE'
              ? `Sin sincronizar la hora del servidor desde hace ${seconds(nowMs - (clock.lastSyncAtMs ?? 0))}`
              : 'La hora del servidor nunca se ha sincronizado',
        detail: { offsetMs: Math.round(clock.offsetMs), syncs: clock.syncs },
      });
  }

  for (const storage of inputs.storage) {
    if (!storage.writable)
      alerts.push({
        key: `STORAGE_NOT_WRITABLE:${storage.label}`,
        message: `${storage.label} (${storage.path}) no se puede escribir: ${storage.error ?? 'desconocido'}`,
      });
    if (storage.freeBytes === undefined) continue;
    if (storage.freeBytes < thresholds.diskMinFreeBytes)
      alerts.push({
        key: `DISK_FREE_LOW:${storage.label}`,
        message: `${storage.label}: solo ${Math.floor(storage.freeBytes / MB)} MB libres (mín. ${Math.floor(thresholds.diskMinFreeBytes / MB)} MB)`,
        detail: { path: storage.path, freeBytes: storage.freeBytes },
      });
    if (storage.totalBytes) {
      const used = 1 - storage.freeBytes / storage.totalBytes;
      if (used > thresholds.diskMaxUsedFraction)
        alerts.push({
          key: `DISK_USAGE_HIGH:${storage.label}`,
          message: `${storage.label}: disco al ${esPct(used, 1)} (máx. ${esPct(thresholds.diskMaxUsedFraction, 0)})`,
          detail: { path: storage.path, usedFraction: used },
        });
    }
  }
  for (const directory of context.directorySizes) {
    if (directory.bytes > directory.maxBytes)
      alerts.push({
        key: `DIRECTORY_SIZE_HIGH:${directory.label}`,
        message: `${directory.label} (${directory.path}) ocupa ${Math.round(directory.bytes / MB)} MB (máx. ${Math.round(directory.maxBytes / MB)} MB)`,
        detail: { bytes: directory.bytes },
      });
  }
  if (context.recentBoots > thresholds.restartMaxBoots)
    alerts.push({
      key: 'RESTART_LOOP',
      message: `${context.recentBoots} arranques en ${seconds(thresholds.restartWindowMs)} (máx. ${thresholds.restartMaxBoots})`,
      detail: { boots: context.recentBoots },
    });
  return alerts;
}

function seconds(ms: number): string {
  return esDuration(ms);
}

export interface AlertMonitorDeps {
  readonly collect: () => Promise<HealthInputs>;
  readonly thresholds: AlertThresholds;
  /** Directories whose total size is checked (runtime.data_dir, logging.dir). */
  readonly directories: readonly { label: string; path: string; maxBytes: number }[];
  readonly directorySize: (path: string) => Promise<number>;
  readonly directorySizeIntervalMs: number;
  readonly recentBoots: (nowMs: number) => number;
  readonly checkIntervalMs: number;
  readonly repeatAfterMs: number;
  readonly notifyRecovery: boolean;
  readonly logger: Pick<Logger, 'info' | 'warn'>;
  /** Telegram delivery; omitted when alerts.telegram or Telegram itself is off. */
  readonly send?: (text: string) => Promise<void>;
  readonly label?: string;
  readonly now?: () => number;
  readonly setInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearInterval?: (timer: unknown) => void;
}

interface ActiveAlert {
  readonly condition: AlertCondition;
  readonly sinceMs: number;
  lastSentAtMs: number;
}

export class AlertMonitor {
  private readonly active = new Map<string, ActiveAlert>();
  private readonly disconnectedSince = new Map<string, number>();
  private directorySizes: DirectorySize[] = [];
  private directorySizesAtMs = Number.NEGATIVE_INFINITY;
  private timer: unknown;
  private running?: Promise<AlertCondition[]>;
  private readonly now: () => number;

  constructor(private readonly deps: AlertMonitorDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer !== undefined) return;
    const schedule = this.deps.setInterval ?? setInterval;
    const timer = schedule(() => void this.check(), this.deps.checkIntervalMs);
    (timer as { unref?: () => void }).unref?.();
    this.timer = timer;
    void this.check();
  }

  stop(): void {
    if (this.timer === undefined) return;
    (this.deps.clearInterval ?? ((handle) => clearInterval(handle as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  /** Currently active alerts (for `/ready` and diagnostics). */
  activeAlerts(): { key: string; message: string; sinceMs: number }[] {
    return [...this.active.values()].map((alert) => ({
      key: alert.condition.key,
      message: alert.condition.message,
      sinceMs: alert.sinceMs,
    }));
  }

  /** One evaluation; overlapping calls share the run in flight. Never rejects. */
  check(): Promise<AlertCondition[]> {
    this.running ??= this.evaluate()
      .catch((error) => {
        this.deps.logger.warn('health_alert_check_failed', { error: String(error) });
        return [] as AlertCondition[];
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async evaluate(): Promise<AlertCondition[]> {
    const inputs = await this.deps.collect();
    const nowMs = inputs.nowMs;
    this.trackDisconnections(inputs);
    await this.refreshDirectorySizes(nowMs);
    const conditions = evaluateAlertConditions(
      inputs,
      {
        disconnectedSinceMs: this.disconnectedSince,
        directorySizes: this.directorySizes,
        recentBoots: this.deps.recentBoots(nowMs),
      },
      this.deps.thresholds,
    );
    const seen = new Set<string>();
    const notifications: string[] = [];
    for (const condition of conditions) {
      seen.add(condition.key);
      const existing = this.active.get(condition.key);
      if (!existing) {
        this.active.set(condition.key, { condition, sinceMs: nowMs, lastSentAtMs: nowMs });
        this.deps.logger.warn('health_alert_raised', {
          key: condition.key,
          message: condition.message,
          ...condition.detail,
        });
        notifications.push(`🚨 ALERTA ${condition.key}\n${condition.message}`);
      } else if (nowMs - existing.lastSentAtMs >= this.deps.repeatAfterMs) {
        existing.lastSentAtMs = nowMs;
        this.deps.logger.warn('health_alert_still_active', {
          key: condition.key,
          message: condition.message,
          activeForMs: nowMs - existing.sinceMs,
        });
        notifications.push(
          `🚨 SIGUE ACTIVA ${condition.key} (desde hace ${seconds(nowMs - existing.sinceMs)})\n${condition.message}`,
        );
      }
    }
    for (const [key, alert] of [...this.active]) {
      if (seen.has(key)) continue;
      this.active.delete(key);
      this.deps.logger.info('health_alert_resolved', { key, activeForMs: nowMs - alert.sinceMs });
      if (this.deps.notifyRecovery)
        notifications.push(`✅ RESUELTA ${key} tras ${seconds(nowMs - alert.sinceMs)}`);
    }
    if (notifications.length && this.deps.send) {
      const header = this.deps.label ? `[${this.deps.label}] ` : '';
      try {
        await this.deps.send(`${header}${notifications.join('\n\n')}`);
      } catch (error) {
        this.deps.logger.warn('health_alert_send_failed', { error: String(error) });
      }
    }
    return conditions;
  }

  private trackDisconnections(inputs: HealthInputs): void {
    const open = new Set<string>();
    for (const symbol of inputs.marketData.symbols) {
      if (!symbol.subscribed || symbol.streamsOpen) {
        open.add(symbol.symbol);
        continue;
      }
      if (!this.disconnectedSince.has(symbol.symbol))
        this.disconnectedSince.set(symbol.symbol, inputs.nowMs);
    }
    for (const symbol of [...this.disconnectedSince.keys()])
      if (open.has(symbol) || !inputs.marketData.symbols.some((s) => s.symbol === symbol))
        this.disconnectedSince.delete(symbol);
  }

  private async refreshDirectorySizes(nowMs: number): Promise<void> {
    if (nowMs - this.directorySizesAtMs < this.deps.directorySizeIntervalMs) return;
    this.directorySizesAtMs = nowMs;
    const sizes: DirectorySize[] = [];
    for (const directory of this.deps.directories) {
      try {
        sizes.push({ ...directory, bytes: await this.deps.directorySize(directory.path) });
      } catch (error) {
        this.deps.logger.warn('health_directory_size_failed', {
          path: directory.path,
          error: String(error),
        });
      }
    }
    this.directorySizes = sizes;
  }
}
