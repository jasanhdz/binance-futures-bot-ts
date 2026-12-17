import { describe, expect, it } from 'vitest';
import { DAY_MS, buildPanel } from './bars';
import { type Strategy, type StrategyContext, runBacktest, weeklySchedule } from './engine';
import { barsFromPrices, panelFromCloses } from './testing';

const T0 = Date.UTC(2024, 0, 1);
const ZERO_COSTS = { takerFeeBps: 0, slippageBps: 0 };
const FIXED = { mode: 'fixed' as const };

function constant(weights: Record<string, number>, name = 'const'): Strategy {
  return { name, create: () => () => weights };
}

function byIndex(fn: (index: number) => Record<string, number>): Strategy {
  return { name: 'byIndex', create: () => (context) => fn(context.index) };
}

describe('next-bar execution', () => {
  it('executes targets decided at close t at the open of t+1', () => {
    const panel = panelFromCloses({ A: [100, 110, 121, 100] }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: constant({ A: 1 }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    expect(Array.from(result.equity)).toEqual([100_000, 110_000, 121_000, 100_000]);
    expect(result.closeTimeMs[0]).toBe(T0 + DAY_MS);
  });

  it('fills at the next open, not at the signal close', () => {
    const panel = buildPanel(
      {
        A: barsFromPrices(T0, DAY_MS, [
          [100, 100],
          [120, 120],
          [120, 130],
        ]),
      },
      DAY_MS,
    );
    const result = runBacktest({
      panel,
      strategy: constant({ A: 1 }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    expect(result.equity[1]).toBeCloseTo(100_000, 6); // bought at 120 (open), not 100
    expect(result.equity[2]).toBeCloseTo((100_000 * 130) / 120, 6);
    expect(result.trades[0].entryPrice).toBe(120);
  });

  it('never exposes bars after t through the strategy API', () => {
    const closes = [10, 11, 12, 13, 14, 15];
    const panel = panelFromCloses({ A: closes }, DAY_MS);
    const seen: { index: number; length: number; last: number; peek: unknown }[] = [];
    const peeking: Strategy = {
      name: 'peek',
      create: () => (context: StrategyContext) => {
        const history = context.history('A');
        // Attempt to read the next bar: the view ends at t, so this is undefined.
        const peek = history.close[history.length];
        seen.push({
          index: context.index,
          length: history.length,
          last: history.close[history.length - 1],
          peek,
        });
        // A "cheating" rule: long if the next close is higher. It can never fire.
        const next = history.close[history.length];
        return { A: next !== undefined && next > history.close[history.length - 1] ? 1 : 0 };
      },
    };
    const result = runBacktest({ panel, strategy: peeking, costs: ZERO_COSTS, sizing: FIXED });
    expect(seen.map((s) => s.length)).toEqual([1, 2, 3, 4, 5]); // not called after the last bar
    for (const s of seen) {
      expect(s.last).toBe(closes[s.index]);
      expect(s.peek).toBeUndefined();
    }
    expect(result.trades).toHaveLength(0);
    expect(result.equity[result.equity.length - 1]).toBe(100_000);
  });

  it('hands out frozen, bounded history views', () => {
    const panel = panelFromCloses({ A: [1, 2, 3] }, DAY_MS);
    runBacktest({
      panel,
      sizing: FIXED,
      strategy: {
        name: 'mutate',
        create: () => (context) => {
          const history = context.history('A');
          expect(Object.isFrozen(history)).toBe(true);
          expect(history.close.length).toBe(context.index + 1);
          expect(() => {
            (history as { length: number }).length = 99;
          }).toThrow();
          return {};
        },
      },
    });
  });

  it('returns empty history before a symbol is listed', () => {
    const panel = buildPanel(
      {
        A: barsFromPrices(T0, DAY_MS, [
          [1, 1],
          [1, 1],
          [1, 1],
        ]),
        B: barsFromPrices(T0 + 2 * DAY_MS, DAY_MS, [[5, 5]]),
      },
      DAY_MS,
    );
    const lengths: number[] = [];
    runBacktest({
      panel,
      sizing: FIXED,
      strategy: {
        name: 'x',
        create: () => (context) => {
          lengths.push(context.history('B').length);
          return { B: 1 };
        },
      },
    });
    expect(lengths).toEqual([0, 0]);
  });
});

describe('costs', () => {
  it('charges taker fee and slippage per side on traded notional', () => {
    const panel = panelFromCloses({ A: [100, 100, 100, 100] }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: byIndex((i) => ({ A: i === 0 ? 1 : 0 })),
      costs: { takerFeeBps: 5, slippageBps: 3 },
      sizing: FIXED,
    });
    // Entry: 100,000 notional → fee 50, slippage 30. Exit: 1000 units × 100 → same.
    expect(result.equity[result.equity.length - 1]).toBeCloseTo(100_000 - 160, 6);
    expect(result.trades).toHaveLength(1);
    const [trade] = result.trades;
    expect(trade.fees).toBeCloseTo(100, 6);
    expect(trade.slippage).toBeCloseTo(60, 6);
    expect(trade.netPnl).toBeCloseTo(-160, 6);
    expect(trade.openAtEnd).toBe(false);
  });

  it('splits the cost of a flip between the closed and the new position', () => {
    const panel = panelFromCloses({ A: [100, 100, 100, 100] }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: byIndex((i) => ({ A: i === 0 ? 1 : -1 })),
      costs: { takerFeeBps: 5, slippageBps: 0 },
      sizing: { mode: 'fixed', rebalanceBand: 1 },
    });
    expect(result.trades.map((t) => t.side)).toEqual(['LONG', 'SHORT']);
    expect(result.trades[0].fees).toBeCloseTo(50 + 50, 6);
    expect(result.trades[1].fees).toBeCloseTo((99_950 * 5) / 10_000, 6);
    expect(result.trades[1].openAtEnd).toBe(true);
  });

  it('keeps the accounting identity and matches the trade ledger', () => {
    const closes = [100, 103, 99, 105, 110, 104, 98, 101, 107, 112];
    const panel = panelFromCloses({ A: closes, B: closes.map((c) => 200 - c) }, DAY_MS);
    const funding = {
      A: closes.map((_, i) => ({ timeMs: T0 + i * DAY_MS + 8 * 3_600_000, rate: 0.0003 })),
      B: closes.map((_, i) => ({ timeMs: T0 + i * DAY_MS + 16 * 3_600_000, rate: -0.0002 })),
    };
    const result = runBacktest({
      panel,
      funding,
      strategy: byIndex((i) => ({ A: i % 3 === 0 ? 1 : -0.5, B: i % 2 === 0 ? 0.7 : 0 })),
      costs: { takerFeeBps: 5, slippageBps: 4 },
      sizing: { mode: 'fixed', rebalanceBand: 0 },
    });
    const sum = (a: Float64Array): number => a.reduce((x, y) => x + y, 0);
    const net =
      sum(result.barGrossPnl) -
      sum(result.barFees) -
      sum(result.barSlippage) -
      sum(result.barFunding);
    const finalEquity = result.equity[result.equity.length - 1];
    expect(finalEquity - 100_000).toBeCloseTo(net, 6);
    const ledger = result.trades.reduce((x, t) => x + t.netPnl, 0);
    expect(ledger).toBeCloseTo(net, 6);
  });
});

describe('funding', () => {
  const panel = panelFromCloses({ A: [100, 100, 100, 100] }, DAY_MS);
  const events = [
    { timeMs: T0 + DAY_MS / 2, rate: 0.01 }, // inside bar 0, before entry: not paid
    { timeMs: T0 + DAY_MS, rate: 0.01 }, // = open of bar 1 (entry instant): belongs to bar 0
    { timeMs: T0 + 2 * DAY_MS, rate: 0.0001 }, // end of bar 1: paid on the bar-1 position
  ];

  it('longs pay positive funding at the funding timestamps they hold through', () => {
    const result = runBacktest({
      panel,
      funding: { A: events },
      strategy: constant({ A: 1 }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    expect(Array.from(result.barFunding)).toEqual([0, 10, 0, 0]);
    expect(result.equity[3]).toBeCloseTo(100_000 - 10, 6);
  });

  it('shorts receive positive funding', () => {
    const result = runBacktest({
      panel,
      funding: { A: events },
      strategy: constant({ A: -1 }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    expect(result.barFunding[1]).toBeCloseTo(-10, 9);
    expect(result.equity[3]).toBeCloseTo(100_000 + 10, 6);
  });

  it('can be scaled or switched off', () => {
    const result = runBacktest({
      panel,
      funding: { A: events },
      strategy: constant({ A: 1 }),
      costs: { ...ZERO_COSTS, fundingMultiplier: 0 },
      sizing: FIXED,
    });
    expect(result.equity[3]).toBe(100_000);
  });
});

describe('sizing', () => {
  function alternating(count: number, step = 0.01, start = 100): number[] {
    const closes = [start];
    for (let i = 1; i < count; i += 1)
      closes.push(closes[i - 1] * (i % 2 === 1 ? 1 + step : 1 - step));
    return closes;
  }

  it('targets volatility from trailing realized vol', () => {
    const lookback = 10;
    const panel = panelFromCloses({ A: alternating(30) }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: constant({ A: 1 }),
      costs: ZERO_COSTS,
      sizing: { mode: 'volTarget', targetVol: 0.2, volLookbackBars: lookback, rebalanceBand: 0 },
    });
    const sigma = 0.01 * Math.sqrt(lookback / (lookback - 1)) * Math.sqrt(365);
    // First eligible bar is index `lookback`; executed at the next open.
    expect(result.weights.A[lookback]).toBe(0);
    expect(result.weights.A[lookback + 1]).toBeCloseTo(0.2 / sigma, 3);
  });

  it('uses inverse-vol weights per position without portfolio scaling', () => {
    const panel = panelFromCloses({ A: alternating(30, 0.01), B: alternating(30, 0.02) }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: constant({ A: 1, B: -1 }),
      costs: ZERO_COSTS,
      sizing: {
        mode: 'volTarget',
        targetVol: 0.2,
        volLookbackBars: 10,
        portfolioScaling: false,
        rebalanceBand: 0,
      },
    });
    const ratio = result.weights.A[20] / result.weights.B[20];
    expect(ratio).toBeCloseTo(-2, 2);
  });

  it('caps gross leverage and refuses caps above 3x', () => {
    const panel = panelFromCloses({ A: [1, 1, 1], B: [1, 1, 1] }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: constant({ A: 5, B: -5 }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    expect(result.weights.A[1]).toBeCloseTo(1, 9);
    expect(result.weights.B[1]).toBeCloseTo(-1, 9);
    expect(result.grossExposure[1]).toBeCloseTo(2, 9);
    expect(() =>
      runBacktest({ panel, strategy: constant({ A: 1 }), sizing: { maxGrossLeverage: 4 } }),
    ).toThrow();
  });

  it('skips small resizes inside the no-trade band', () => {
    const panel = panelFromCloses({ A: [100, 100, 100, 100, 100] }, DAY_MS);
    const strategy = byIndex((i) => ({ A: i % 2 === 0 ? 1 : 1.1 }));
    const banded = runBacktest({
      panel,
      strategy,
      costs: { takerFeeBps: 5, slippageBps: 0 },
      sizing: FIXED,
    });
    const unbanded = runBacktest({
      panel,
      strategy,
      costs: { takerFeeBps: 5, slippageBps: 0 },
      sizing: { mode: 'fixed', rebalanceBand: 0 },
    });
    expect(banded.barTradedNotional.filter((x) => x > 0)).toHaveLength(1);
    expect(unbanded.barTradedNotional.filter((x) => x > 0).length).toBe(4);
  });
});

describe('calendar rebalance schedule', () => {
  it('fires only at the configured weekday close', () => {
    const schedule = weeklySchedule(1, 0);
    expect(schedule(Date.UTC(2024, 0, 8))).toBe(true); // Monday 00:00 UTC
    expect(schedule(Date.UTC(2024, 0, 7))).toBe(false); // Sunday
    expect(schedule(Date.UTC(2024, 0, 8, 4))).toBe(false); // Monday 04:00
    expect(() => weeklySchedule(7)).toThrow();
  });

  it('evaluates the strategy weekly and lets positions drift in between', () => {
    // 2024-01-01 is a Monday; daily bars close at 00:00 of the next day.
    const closes = Array.from({ length: 21 }, (_, i) => 100 + i);
    const panel = panelFromCloses({ A: closes }, DAY_MS);
    const calls: number[] = [];
    const strategy: Strategy = {
      name: 'weekly',
      create: () => (context) => {
        calls.push(context.index);
        return { A: 1 };
      },
    };
    const result = runBacktest({
      panel,
      strategy,
      costs: { takerFeeBps: 10, slippageBps: 0 },
      sizing: { mode: 'fixed', rebalanceBand: 0 },
      rebalanceAt: weeklySchedule(1, 0),
    });
    // Bar 6 closes on Monday 2024-01-08 00:00, bar 13 on 2024-01-15.
    expect(calls).toEqual([6, 13]);
    expect(result.barTradedNotional.filter((x) => x > 0)).toHaveLength(2);
    expect(Array.from(result.weights.A.slice(0, 7)).every((w) => w === 0)).toBe(true);
    expect(result.weights.A[7]).toBe(1);
  });
});
