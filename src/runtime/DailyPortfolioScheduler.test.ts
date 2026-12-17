import { describe, expect, it } from 'vitest';
import type { Logger } from '../observability/Logger';
import { DAY_MS, DailyPortfolioScheduler, nextDailyRunAt } from './DailyPortfolioScheduler';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function harness(statuses: string[], logger: Logger = silent) {
  let now = Date.parse('2026-12-17T10:00:00Z');
  const timers: { at: number; callback: () => void }[] = [];
  let runs = 0;
  const scheduler = new DailyPortfolioScheduler({
    job: {
      name: 'test',
      runDue: async () => {
        runs += 1;
        const status = statuses.shift() ?? 'UP_TO_DATE';
        if (status === 'THROW') throw new Error('boom');
        return { status };
      },
    },
    delayMs: 120_000,
    retryMs: 300_000,
    busyRetryMs: 15_000,
    logger,
    now: () => now,
    setTimer: (callback, ms) => {
      const timer = { at: now + ms, callback };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      const index = timers.indexOf(handle as (typeof timers)[number]);
      if (index >= 0) timers.splice(index, 1);
    },
  });
  return {
    scheduler,
    runs: () => runs,
    timers,
    advanceToNextTimer: async () => {
      const timer = timers.shift()!;
      now = timer.at;
      timer.callback();
      await scheduler.trigger();
    },
    now: () => now,
  };
}

describe('DailyPortfolioScheduler', () => {
  it('computes the next 00:00 UTC + delay', () => {
    const t = Date.parse('2026-12-17T00:01:00Z');
    expect(nextDailyRunAt(t, 120_000)).toBe(Date.parse('2026-12-17T00:02:00Z'));
    expect(nextDailyRunAt(t + 60_000, 120_000)).toBe(Date.parse('2026-12-18T00:02:00Z'));
  });

  it('runs at start (catch-up) and then after each daily close', async () => {
    const h = harness(['PROCESSED']);
    h.scheduler.start();
    await h.scheduler.trigger();
    expect(h.runs()).toBe(1);
    expect(h.timers[0].at).toBe(Date.parse('2026-12-18T00:02:00Z'));
    await h.advanceToNextTimer();
    expect(h.runs()).toBe(2);
    expect(h.timers[0].at).toBe(Date.parse('2026-12-18T00:02:00Z') + DAY_MS);
    await h.scheduler.stop();
    expect(h.timers).toHaveLength(0);
  });

  it('retries every retryMs while data is not ready or the job fails', async () => {
    const h = harness(['NOT_READY', 'THROW', 'PROCESSED']);
    h.scheduler.start();
    await h.scheduler.trigger();
    expect(h.timers[0].at - h.now()).toBe(300_000);
    await h.advanceToNextTimer();
    expect(h.scheduler.health()).toMatchObject({ lastStatus: 'ERROR' });
    expect(h.timers[0].at - h.now()).toBe(300_000);
    await h.advanceToNextTimer();
    expect(h.timers[0].at).toBe(Date.parse('2026-12-18T00:02:00Z'));
    await h.scheduler.stop();
  });

  it('retries a BUSY run shortly with a bounded backoff (never waits a whole period)', async () => {
    const h = harness(['BUSY', 'BUSY', 'BUSY', 'BUSY', 'BUSY', 'BUSY', 'PROCESSED']);
    h.scheduler.start();
    await h.scheduler.trigger();
    const delays: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      delays.push(h.timers[0].at - h.now());
      await h.advanceToNextTimer();
    }
    expect(delays).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000]);
    expect(h.runs()).toBe(7);
    // Back on the daily schedule; the backoff restarts after a non-BUSY run.
    expect(h.timers[0].at).toBe(Date.parse('2026-12-18T00:02:00Z'));
    await h.scheduler.stop();
  });

  it('logs every run outcome once at info, with the next run', async () => {
    const events: { level: string; message: string; context?: unknown }[] = [];
    const at = (level: string) => (message: string, context?: unknown) =>
      void events.push({ level, message, context });
    const logger = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
    const h = harness(['UP_TO_DATE', 'BUSY'], logger);
    h.scheduler.start();
    await h.scheduler.trigger();
    await h.advanceToNextTimer();
    await h.advanceToNextTimer();
    const results = events.filter((e) => e.message === 'daily_portfolio_job_result');
    expect(results.map((e) => e.level)).toEqual(['info', 'info', 'info']);
    expect(results.map((e) => (e.context as { status: string }).status)).toEqual([
      'UP_TO_DATE',
      'BUSY',
      'UP_TO_DATE',
    ]);
    expect(results[1].context).toMatchObject({ job: 'test', retry: true });
    expect((results[1].context as { nextRunAtMs: number }).nextRunAtMs).toBe(h.now());
    await h.scheduler.stop();
  });

  it('never overlaps two runs', async () => {
    const h = harness([]);
    const a = h.scheduler.trigger();
    const b = h.scheduler.trigger();
    expect(a).toBe(b);
    await a;
    expect(h.runs()).toBe(1);
    await h.scheduler.stop();
  });
});

describe('DailyPortfolioScheduler shutdown', () => {
  it('cancels a run in progress and waits for it', async () => {
    let release!: () => void;
    let cancelled = false;
    const scheduler = new DailyPortfolioScheduler({
      job: {
        name: 'slow',
        runDue: () =>
          new Promise((resolve, reject) => {
            release = () => (cancelled ? reject(new Error('cancelled')) : resolve({ status: 'X' }));
          }),
        cancel: () => {
          cancelled = true;
          release();
        },
      },
      delayMs: 0,
      logger: silent,
      setTimer: () => undefined,
      clearTimer: () => undefined,
    });
    scheduler.start();
    await scheduler.stop();
    expect(cancelled).toBe(true);
  });
});
