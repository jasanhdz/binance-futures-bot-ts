import { describe, expect, it } from 'vitest';
import { DAY_MS, DailyPortfolioScheduler, nextDailyRunAt } from './DailyPortfolioScheduler';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function harness(statuses: string[]) {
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
    logger: silent,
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
