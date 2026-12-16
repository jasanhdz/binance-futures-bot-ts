/**
 * Binance server-time offset for signed requests.
 *
 * Signed REST calls carry `timestamp`; Binance rejects them with -1021 when the
 * timestamp is ahead of server time or older than `recvWindow`. The local clock
 * drifts (NTP steps, VM pauses), so the offset to `GET /fapi/v1/time` is
 * measured at startup and every `execution.clock_sync_interval_ms`, and every
 * signed request is stamped with `now()` instead of `Date.now()`.
 *
 * Offset = serverTime - midpoint(local send, local receive): the request's
 * round trip is split evenly, which bounds the error by RTT/2.
 */

export interface ServerClockOptions {
  /** Reads Binance server time (ms). Must not be a signed request. */
  fetchServerTime: () => Promise<number>;
  /** Re-sync period; 0 disables the periodic sync. */
  intervalMs: number;
  logger?: {
    info(message: string, context?: unknown): void;
    warn(message: string, context?: unknown): void;
  };
  /** Local wall clock (tests). */
  localNow?: () => number;
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
  clearInterval?: (timer: any) => void;
}

export interface ServerClockHealth {
  offsetMs: number;
  lastRoundTripMs?: number;
  lastSyncAtMs?: number;
  syncs: number;
  failures: number;
}

export class ServerClock {
  private offset = 0;
  private lastRoundTripMs?: number;
  private lastSyncAtMs?: number;
  private syncs = 0;
  private failures = 0;
  private inflight?: Promise<number>;
  private timer?: unknown;
  private readonly localNow: () => number;

  constructor(private readonly options: ServerClockOptions) {
    this.localNow = options.localNow ?? Date.now;
  }

  /** Server-aligned epoch milliseconds for request timestamps. */
  now(): number {
    return Math.round(this.localNow() + this.offset);
  }

  get offsetMs(): number {
    return this.offset;
  }

  health(): ServerClockHealth {
    return {
      offsetMs: this.offset,
      lastRoundTripMs: this.lastRoundTripMs,
      lastSyncAtMs: this.lastSyncAtMs,
      syncs: this.syncs,
      failures: this.failures,
    };
  }

  /**
   * Measures the offset once. Concurrent callers share the same measurement
   * (a burst of -1021 errors triggers one /time request). On failure the last
   * known offset is kept and the error is rethrown.
   */
  sync(): Promise<number> {
    this.inflight ??= this.measure().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /** First sync (errors are logged, not thrown) + periodic re-sync. */
  async start(): Promise<void> {
    await this.sync().catch(() => undefined);
    if (this.timer || this.options.intervalMs <= 0) return;
    const schedule = this.options.setInterval ?? setInterval;
    const handle = schedule(() => void this.sync().catch(() => undefined), this.options.intervalMs);
    handle.unref?.();
    this.timer = handle;
  }

  stop(): void {
    if (!this.timer) return;
    (this.options.clearInterval ?? clearInterval)(this.timer as NodeJS.Timeout);
    this.timer = undefined;
  }

  private async measure(): Promise<number> {
    const sentAt = this.localNow();
    let serverTime: number;
    try {
      serverTime = Number(await this.options.fetchServerTime());
      if (!Number.isFinite(serverTime) || serverTime <= 0)
        throw new Error(`SERVER_TIME_INVALID:${serverTime}`);
    } catch (error) {
      this.failures++;
      this.options.logger?.warn('server_clock_sync_failed', {
        error: String(error),
        keptOffsetMs: this.offset,
      });
      throw error;
    }
    const receivedAt = this.localNow();
    const previous = this.offset;
    this.offset = serverTime - (sentAt + receivedAt) / 2;
    this.lastRoundTripMs = receivedAt - sentAt;
    this.lastSyncAtMs = receivedAt;
    this.syncs++;
    if (this.syncs === 1 || Math.abs(this.offset - previous) > 500)
      this.options.logger?.info('server_clock_synced', {
        offsetMs: Math.round(this.offset),
        previousOffsetMs: Math.round(previous),
        roundTripMs: this.lastRoundTripMs,
      });
    return this.offset;
  }
}

/** Binance -1021: "Timestamp for this request is outside of the recvWindow" (or ahead of server time). */
export function isTimestampError(error: unknown): boolean {
  const value = error as {
    code?: unknown;
    message?: unknown;
    response?: { data?: { code?: unknown } };
  } | null;
  const codes = [value?.code, value?.response?.data?.code].map(Number);
  if (codes.includes(-1021)) return true;
  return typeof value?.message === 'string' && /"code"\s*:\s*-1021\b/.test(value.message);
}

/**
 * Runs a signed request; on -1021 re-syncs the clock and, only when `retry` is
 * true (reads and idempotent mutations), sends it once more with a fresh
 * timestamp. Order placement passes `retry: false`: the error propagates to the
 * caller's clientOrderId reconciliation instead of a blind resend.
 */
export async function withTimestampRecovery<T>(
  clock: Pick<ServerClock, 'sync'> | undefined,
  task: () => Promise<T>,
  retry: boolean,
): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (!clock || !isTimestampError(error)) throw error;
    await clock.sync().catch(() => undefined);
    if (!retry) throw error;
    return task();
  }
}
