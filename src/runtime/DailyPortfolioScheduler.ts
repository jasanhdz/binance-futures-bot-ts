/**
 * Runs a daily portfolio job once per UTC day, `delayMs` after the 00:00 UTC daily close
 * (the bar must be closed and published), plus once at start to catch up days missed
 * while the bot was down. When the job reports that data is not ready (or fails), it is
 * retried every `retryMs` until the next daily close. The job itself is idempotent per
 * day; the scheduler only decides when to call it and never overlaps two runs.
 */
import type { Logger } from '../observability/Logger';

export const DAY_MS = 86_400_000;
export const DEFAULT_RETRY_MS = 5 * 60_000;

/** Runtime handle of a portfolio strategy (started/stopped by `BotRuntime`). */
export interface PortfolioStrategyRuntime {
  readonly name: string;
  start(): void;
  stop(): Promise<void>;
  snapshot(): Record<string, unknown>;
}

export interface DailyPortfolioJob {
  readonly name: string;
  runDue(): Promise<{ status: string; processedDays?: readonly string[] }>;
  /** Asks a run in progress to stop early (shutdown). */
  cancel?(): void;
}

export interface DailyPortfolioSchedulerOptions {
  readonly job: DailyPortfolioJob;
  readonly delayMs: number;
  readonly logger: Logger;
  readonly retryMs?: number;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/** First `00:00 UTC + delayMs` strictly after `nowMs`. */
export function nextDailyRunAt(nowMs: number, delayMs: number): number {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS + delayMs;
  return today > nowMs ? today : today + DAY_MS;
}

export class DailyPortfolioScheduler {
  private timer: unknown;
  private inFlight: Promise<void> | undefined;
  private stopped = true;
  private nextRunAtMs: number | null = null;
  private lastStatus: string | null = null;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly options: DailyPortfolioSchedulerOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((callback, ms) => {
        const handle = setTimeout(callback, ms);
        handle.unref?.();
        return handle;
      });
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  /** Runs the job now (catch-up), then on schedule. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.options.logger.info('daily_portfolio_scheduler_started', {
      job: this.options.job.name,
      delayMs: this.options.delayMs,
    });
    void this.trigger();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    this.nextRunAtMs = null;
    if (this.inFlight) this.options.job.cancel?.();
    await this.inFlight;
  }

  health(): Record<string, unknown> {
    return {
      job: this.options.job.name,
      running: this.inFlight !== undefined,
      nextRunAtMs: this.nextRunAtMs,
      lastStatus: this.lastStatus,
    };
  }

  /** Runs the job immediately unless a run is in flight (tests and operator tooling). */
  trigger(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const run = this.runOnce().finally(() => {
      this.inFlight = undefined;
      this.schedule();
    });
    this.inFlight = run;
    return run;
  }

  private async runOnce(): Promise<void> {
    try {
      const result = await this.options.job.runDue();
      this.lastStatus = result.status;
    } catch (error) {
      this.lastStatus = 'ERROR';
      if (this.stopped) return; // cancelled by shutdown
      this.options.logger.error('daily_portfolio_job_failed', {
        job: this.options.job.name,
        error: String(error),
      });
    }
  }

  private schedule(): void {
    if (this.stopped) return;
    const now = this.now();
    const daily = nextDailyRunAt(now, this.options.delayMs);
    const retry = this.lastStatus === 'NOT_READY' || this.lastStatus === 'ERROR';
    const at = retry ? Math.min(daily, now + (this.options.retryMs ?? DEFAULT_RETRY_MS)) : daily;
    this.nextRunAtMs = at;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = this.setTimer(
      () => {
        this.timer = undefined;
        void this.trigger();
      },
      Math.max(0, at - now),
    );
  }
}
