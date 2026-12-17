import { describe, expect, it } from 'vitest';
import type { FundingEvent } from '../lib/costs';
import { DAY_MS, HOUR_MS, buildPanel } from './bars';
import {
  type EventSpec,
  type OpenInterestSeries,
  dailyPortfolioReturns,
  detectEvents,
  eventPath,
  fundingCumulative,
  fundingExtremeAt,
  hourlySeries,
  openInterestAt,
  randomTimeIndexes,
  rollingVol,
  simulateTrade,
} from './reversal';
import { panelFromCloses } from './testing';

const T0 = Date.UTC(2024, 0, 1);
const NO_COSTS = { feeBps: 0, slippageBps: 0, fundingMultiplier: 1 };

/** Alternating ±0.5 % hourly path (σ ≈ 0.5 %) with an optional shock at `shockAt`. */
function noisyCloses(n: number, shockAt?: number, shock = 0): number[] {
  const closes: number[] = [100];
  for (let i = 1; i < n; i += 1) {
    const step = i === shockAt ? shock : i % 2 === 0 ? 0.005 : -0.005;
    closes.push(closes[i - 1] * Math.exp(step));
  }
  return closes;
}

const E1: EventSpec = {
  id: 'E1-k3-1h',
  family: 'E1',
  k: 3,
  windowHours: 1,
  volLookbackHours: 48,
  cooldownHours: 24,
};

describe('rollingVol', () => {
  it('uses only the trailing returns up to the index', () => {
    const series = hourlySeries(panelFromCloses({ X: noisyCloses(100) }, HOUR_MS), 'X');
    const vol = rollingVol(series, 10);
    expect(Number.isNaN(vol[9])).toBe(true);
    expect(vol[10]).toBeCloseTo(0.005 * Math.sqrt(10 / 9), 6);
    expect(vol[60]).toBeCloseTo(vol[10], 9);
  });
});

describe('detectEvents', () => {
  it('fades a shock at the close of its bar and de-clusters', () => {
    const closes = noisyCloses(200, 100, -0.04);
    // A second shock 10 h later is inside the cooldown and must be ignored.
    closes.splice(110, 90, ...noisyCloses(90).map((c) => (c / 100) * closes[109] * 1.0));
    const series = hourlySeries(panelFromCloses({ X: closes }, HOUR_MS), 'X');
    const events = detectEvents(series, E1, { maxHoldHours: 24 });
    expect(events).toHaveLength(1);
    expect(events[0].index).toBe(100);
    expect(events[0].side).toBe(1);
    expect(events[0].z).toBeLessThan(-3);
    expect(events[0].timeMs).toBe(T0 + 101 * HOUR_MS);
  });

  it('does not see a shock before its bar closes (no look-ahead)', () => {
    const closes = noisyCloses(200, 100, -0.04);
    const truncated = closes.slice(0, 100 + 1 + 24);
    const series = hourlySeries(panelFromCloses({ X: truncated }, HOUR_MS), 'X');
    const events = detectEvents(series, E1, { maxHoldHours: 24 });
    expect(events).toHaveLength(0); // exit bar would be past the end
    const longer = hourlySeries(panelFromCloses({ X: closes.slice(0, 127) }, HOUR_MS), 'X');
    expect(detectEvents(longer, E1, { maxHoldHours: 24 }).map((e) => e.index)).toEqual([100]);
    const before = hourlySeries(panelFromCloses({ X: closes.slice(0, 100) }, HOUR_MS), 'X');
    expect(detectEvents(before, E1, { maxHoldHours: 0 })).toHaveLength(0);
  });

  it('skips windows with forward-filled gaps', () => {
    const closes = noisyCloses(200, 100, -0.04);
    const bars = closes.map((close, i) => ({
      openTimeMs: T0 + i * HOUR_MS,
      open: i === 0 ? close : closes[i - 1],
      high: close,
      low: close,
      close,
      volume: 1,
    }));
    bars.splice(100, 1); // bar 100 missing → forward-filled → no tradeable event there
    const series = hourlySeries(buildPanel({ X: bars }, HOUR_MS), 'X');
    expect(detectEvents(series, E1, { maxHoldHours: 24 }).some((e) => e.index === 100)).toBe(false);
  });

  it('E2 requires an open-interest drop known at decision time', () => {
    const closes = noisyCloses(200, 100, -0.04);
    const series = hourlySeries(panelFromCloses({ X: closes }, HOUR_MS), 'X');
    const times: number[] = [];
    const values: number[] = [];
    for (let t = T0; t < T0 + 200 * HOUR_MS; t += 5 * 60_000) {
      times.push(t);
      // OI falls 5 % between 100:55 and 101:00 (decision at 101:00 sees only ≤ 100:55).
      values.push(t >= T0 + 101 * HOUR_MS - 5 * 60_000 ? 95 : 100);
    }
    const oi: OpenInterestSeries = {
      timeMs: Float64Array.from(times),
      openInterest: Float64Array.from(values),
    };
    const spec: EventSpec = { ...E1, id: 'E2', family: 'E2', oiDrop: 0.03 };
    const seen = detectEvents(series, spec, { openInterest: oi, maxHoldHours: 24 });
    expect(seen.map((e) => e.index)).toEqual([100]);
    expect(seen[0].oiChange).toBeCloseTo(-0.05, 9);
    // If the drop is stamped exactly at the decision time it is not yet usable.
    const late: OpenInterestSeries = {
      timeMs: oi.timeMs,
      openInterest: Float64Array.from(times.map((t) => (t >= T0 + 101 * HOUR_MS ? 95 : 100))),
    };
    expect(detectEvents(series, spec, { openInterest: late, maxHoldHours: 24 })).toHaveLength(0);
  });

  it('E3 needs crowded funding on the side hurt by the move', () => {
    const closes = noisyCloses(24 * 200, 24 * 190, -0.04);
    const series = hourlySeries(panelFromCloses({ X: closes }, HOUR_MS), 'X');
    const funding: FundingEvent[] = [];
    for (let t = T0; t < T0 + 200 * DAY_MS; t += 8 * HOUR_MS) {
      funding.push({ timeMs: t, rate: t >= T0 + 189 * DAY_MS ? 0.001 : 0.0001 });
    }
    const spec: EventSpec = { ...E1, id: 'E3', family: 'E3', fundingTail: 0.05 };
    const long = detectEvents(series, spec, { funding, maxHoldHours: 24 });
    expect(long.map((e) => e.index)).toEqual([24 * 190]);
    expect(long[0].side).toBe(1);
    // Crowded shorts and a drop: no event.
    const negative = funding.map((e) => ({ ...e, rate: -e.rate }));
    expect(detectEvents(series, spec, { funding: negative, maxHoldHours: 24 })).toHaveLength(0);
  });
});

describe('openInterestAt / fundingExtremeAt', () => {
  it('applies the publication lag and staleness limit', () => {
    const oi: OpenInterestSeries = {
      timeMs: Float64Array.from([0, 5, 10].map((m) => m * 60_000)),
      openInterest: Float64Array.from([1, 2, 3]),
    };
    expect(openInterestAt(oi, 10 * 60_000)).toBe(2);
    expect(openInterestAt(oi, 15 * 60_000)).toBe(3);
    expect(Number.isNaN(openInterestAt(oi, 60 * 60_000))).toBe(true);
  });

  it('ignores funding settled after the decision time and needs 180 days', () => {
    const events: FundingEvent[] = [];
    for (let t = 0; t <= 200 * DAY_MS; t += 8 * HOUR_MS) events.push({ timeMs: t, rate: 0.0001 });
    events.push({ timeMs: 200 * DAY_MS + 8 * HOUR_MS, rate: 0.01 });
    expect(fundingExtremeAt(events, 200 * DAY_MS, 0.05)?.crowd).toBe(0);
    expect(fundingExtremeAt(events, 200 * DAY_MS + 8 * HOUR_MS, 0.05)?.crowd).toBe(1);
    expect(fundingExtremeAt(events, 100 * DAY_MS, 0.05)).toBeUndefined();
  });
});

describe('simulateTrade', () => {
  const closes = [100, 100, 102, 104, 101, 99, 98, 100, 101, 102];
  const series = hourlySeries(panelFromCloses({ X: closes }, HOUR_MS), 'X');

  it('enters at the next open and exits after the hold', () => {
    const trade = simulateTrade(series, [], 1, 1, 3, NO_COSTS)!;
    expect(trade.entryIndex).toBe(2);
    expect(trade.exitIndex).toBe(5);
    // open[2] = close[1] = 100, open[5] = close[4] = 101
    expect(trade.grossBps).toBeCloseTo(100, 9);
    expect(trade.netBps).toBeCloseTo(100, 9);
  });

  it('charges fees, slippage and funding inside (entry, exit]', () => {
    const entryMs = T0 + 2 * HOUR_MS;
    const funding = [
      { timeMs: entryMs, rate: 0.001 },
      { timeMs: entryMs + HOUR_MS, rate: 0.001 },
      { timeMs: entryMs + 3 * HOUR_MS, rate: 0.001 },
      { timeMs: entryMs + 4 * HOUR_MS, rate: 0.001 },
    ];
    const costs = { feeBps: 5, slippageBps: 5, fundingMultiplier: 1 };
    const short = simulateTrade(series, funding, 1, -1, 3, costs)!;
    expect(short.fundingBps).toBeCloseTo(-20, 9); // short receives two settlements
    expect(short.netBps).toBeCloseTo(-100 - 20 + 20, 9);
    const cumulative = fundingCumulative(series, funding);
    const fast = simulateTrade(series, cumulative, 1, -1, 3, costs)!;
    expect(fast.fundingBps).toBeCloseTo(short.fundingBps, 9);
  });

  it('stops at the open after the breaching close', () => {
    const trade = simulateTrade(series, [], 3, 1, 5, NO_COSTS, 0.02)!;
    // entry open[4] = 104; close[4] = 101 (−2.9 %) → exit at open[5] = 101
    expect(trade.stopped).toBe(true);
    expect(trade.exitIndex).toBe(5);
    expect(trade.grossBps).toBeCloseTo((101 / 104 - 1) * 10_000, 9);
  });

  it('returns undefined past the end and builds paths', () => {
    expect(simulateTrade(series, [], 6, 1, 5, NO_COSTS)).toBeUndefined();
    const path = eventPath(series, 1, -1, 10);
    expect(path[0]).toBeCloseTo(-200, 9);
    expect(Number.isNaN(path[9])).toBe(true);
  });
});

describe('dailyPortfolioReturns', () => {
  it('adds weighted trade PnL by day and matches the trade net return', () => {
    const closes = Array.from({ length: 72 }, (_, i) => 100 + i * 0.1);
    const series = hourlySeries(panelFromCloses({ X: closes }, HOUR_MS), 'X');
    const funding = [{ timeMs: T0 + 24 * HOUR_MS, rate: 0.0005 }];
    const costs = { feeBps: 5, slippageBps: 5, fundingMultiplier: 1 };
    const trade = simulateTrade(series, funding, 20, 1, 10, costs)!;
    const { days, returns } = dailyPortfolioReturns(
      [trade],
      { X: series },
      { X: funding },
      0.5,
      costs,
      '2024-01-01',
      '2024-01-03',
    );
    expect(days).toEqual(['2024-01-01', '2024-01-02', '2024-01-03']);
    const total = returns.reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo((0.5 * trade.netBps) / 10_000, 12);
    expect(returns[0]).not.toBe(0);
    expect(returns[1]).not.toBe(0);
    expect(returns[2]).toBe(0);
  });
});

describe('randomTimeIndexes', () => {
  it('keeps symbol, hour of day and year, deterministically', () => {
    const series = hourlySeries(panelFromCloses({ X: noisyCloses(24 * 400) }, HOUR_MS), 'X');
    const refs = [{ symbol: 'X', decisionIndex: 24 * 50 + 7 }];
    const a = randomTimeIndexes(refs, { X: series }, { X: 100 }, 24, 3);
    const b = randomTimeIndexes(refs, { X: series }, { X: 100 }, 24, 3);
    expect(a).toEqual(b);
    expect(a[0] % 24).toBe(7);
    expect(new Date(series.openTimeMs[a[0]]).getUTCFullYear()).toBe(2024);
    expect(a[0]).toBeGreaterThanOrEqual(100);
  });
});
