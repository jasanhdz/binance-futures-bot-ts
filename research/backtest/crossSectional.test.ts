import { describe, expect, it } from 'vitest';
import { DAY_MS, buildPanel } from './bars';
import {
  type RebalanceRecord,
  type XsMomentumConfig,
  annualizedCovariance,
  eligibleUniverseLong,
  evolveMembership,
  isEligible,
  legWeights,
  randomMembershipStrategy,
  scaleToTargetVol,
  selectBuckets,
  trailingReturn,
  xsMomentumStrategy,
} from './crossSectional';
import { type SymbolHistory, runBacktest, weeklySchedule } from './engine';
import { seededRandom } from '../lib/stats';
import { barsFromPrices } from './testing';

const T0 = Date.UTC(2024, 0, 1); // Monday

function history(close: number[], volume: number[]): SymbolHistory {
  return {
    length: close.length,
    openTimeMs: Float64Array.from(close.map((_, i) => T0 + i * DAY_MS)),
    open: Float64Array.from(close),
    high: Float64Array.from(close),
    low: Float64Array.from(close),
    close: Float64Array.from(close),
    volume: Float64Array.from(volume),
  };
}

const CONFIG: XsMomentumConfig = {
  lookbackDays: 7,
  skipDays: 0,
  ranking: 'raw',
  fraction: 1 / 3,
  side: 'LS',
  weighting: 'equal',
  targetVol: 0.2,
  maxGross: 2,
  volLookbackDays: 10,
  eligibility: { minBars: 12, advDays: 5, minAdvUsd: 1000 },
  minEligible: 3,
};

/** Six symbols with distinct constant drifts plus deterministic noise. */
function trendingPanel(days: number) {
  const drifts: Record<string, number> = {
    A: 0.02,
    B: 0.01,
    C: 0.004,
    D: -0.004,
    E: -0.01,
    F: -0.02,
  };
  const bars: Record<string, ReturnType<typeof barsFromPrices>> = {};
  const random = seededRandom(7);
  for (const [symbol, drift] of Object.entries(drifts)) {
    let price = 100;
    const rows: [number, number][] = [];
    for (let i = 0; i < days; i += 1) {
      const next = price * (1 + drift + (random() - 0.5) * 0.01);
      rows.push([price, next]);
      price = next;
    }
    bars[symbol] = barsFromPrices(T0, DAY_MS, rows).map((bar) => ({ ...bar, volume: 1000 }));
  }
  return buildPanel(bars, DAY_MS);
}

describe('cross-sectional helpers', () => {
  it('computes trailing returns with an optional skip', () => {
    const close = [100, 110, 121, 133.1];
    expect(trailingReturn(close, 3, 2)).toBeCloseTo(0.21, 10);
    expect(trailingReturn(close, 3, 2, 1)).toBeCloseTo(0.21, 10); // 100 → 121
    expect(trailingReturn(close, 3, 3, 1)).toBeNaN();
  });

  it('applies listing age, last-day volume and average quote volume', () => {
    const rule = { minBars: 5, advDays: 3, minAdvUsd: 100 };
    expect(isEligible(history([10, 10, 10, 10], [20, 20, 20, 20]), rule)).toBe(false); // age
    expect(isEligible(history([10, 10, 10, 10, 10], [20, 20, 20, 20, 0]), rule)).toBe(false);
    expect(isEligible(history([10, 10, 10, 10, 10], [0, 0, 5, 5, 5]), rule)).toBe(false); // 50 < 100
    expect(isEligible(history([10, 10, 10, 10, 10], [0, 0, 10, 10, 10]), rule)).toBe(true);
  });

  it('ranks with deterministic ties and floor-sized legs', () => {
    const scores = [
      { symbol: 'B', score: 1 },
      { symbol: 'A', score: 1 },
      { symbol: 'C', score: 0 },
      { symbol: 'D', score: -1 },
      { symbol: 'E', score: Number.NaN },
      { symbol: 'F', score: -2 },
      { symbol: 'G', score: 0.5 },
    ];
    expect(selectBuckets(scores, 1 / 3)).toEqual({ long: ['A', 'B'], short: ['D', 'F'] });
    expect(selectBuckets(scores, 1 / 5)).toEqual({ long: ['A'], short: ['F'] });
    expect(selectBuckets(scores.slice(0, 2), 1 / 3)).toEqual({ long: [], short: [] });
  });

  it('builds dollar-neutral inverse-vol legs and scales to the volatility target', () => {
    const vols = { A: 0.01, B: 0.02, C: 0.04 };
    const long = legWeights(['A', 'B'], vols, 'inverseVol', 1);
    expect(long.A).toBeCloseTo(2 / 3, 10);
    expect(long.B).toBeCloseTo(1 / 3, 10);
    const short = legWeights(['C'], vols, 'equal', -1);
    expect(short.C).toBe(-1);
    const cov = { A: { A: 0.04, B: 0 }, B: { A: 0, B: 0.04 } };
    // Uncorrelated, σ = 20 % each: w = (0.5, 0.5) → σ_p = 0.2·√0.5; scaled to 10 %.
    const scaled = scaleToTargetVol({ A: 0.5, B: 0.5 }, cov, 0.1, 2);
    expect(Math.sqrt(scaled.A ** 2 * 0.04 + scaled.B ** 2 * 0.04)).toBeCloseTo(0.1, 10);
    // Gross cap binds: a 40 % target would need gross 2.83.
    const capped = scaleToTargetVol({ A: 0.5, B: 0.5 }, cov, 0.4, 2);
    expect(Math.abs(capped.A) + Math.abs(capped.B)).toBeCloseTo(2, 10);
  });

  it('annualizes the sample covariance', () => {
    const cov = annualizedCovariance({ A: [0.01, -0.01], B: [0.02, -0.02] });
    expect(cov.A.A).toBeCloseTo(0.0002 * 365, 10);
    expect(cov.A.B).toBeCloseTo(0.0004 * 365, 10);
  });

  it('evolves random memberships with the requested number of changes', () => {
    const random = seededRandom(3);
    const available = ['A', 'B', 'C', 'D', 'E', 'F'];
    const first = evolveMembership([], available, 2, 2, random);
    expect(first).toHaveLength(2);
    const same = evolveMembership(first, available, 2, 0, random);
    expect(same).toEqual(first);
    const swapped = evolveMembership(first, available, 2, 1, random);
    expect(swapped.filter((s) => first.includes(s))).toHaveLength(1);
    // Members that are no longer available are always dropped.
    const shrunk = evolveMembership(['A', 'Z'], available, 2, 0, random);
    expect(shrunk).toContain('A');
    expect(shrunk).not.toContain('Z');
  });
});

describe('xsMomentumStrategy in the engine', () => {
  const run = (config: XsMomentumConfig, records?: RebalanceRecord[]) =>
    runBacktest({
      panel: trendingPanel(80),
      strategy: xsMomentumStrategy('xs', config, records ? (r) => records.push(r) : undefined),
      costs: { takerFeeBps: 0, slippageBps: 0 },
      sizing: { mode: 'fixed', rebalanceBand: 0, maxGrossLeverage: 2 },
      rebalanceAt: weeklySchedule(1, 0),
    });

  it('goes long the winners and short the losers, dollar-neutral, weekly', () => {
    const records: RebalanceRecord[] = [];
    const result = run(CONFIG, records);
    expect(records.length).toBeGreaterThan(5);
    const active = records.filter((r) => r.long.length > 0);
    expect(active[0].long).toEqual(['A', 'B']);
    expect(active[0].short).toEqual(['E', 'F']);
    const t = active[0].index + 1;
    const net = ['A', 'B', 'C', 'D', 'E', 'F'].reduce((sum, s) => sum + result.weights[s][t], 0);
    expect(Math.abs(net)).toBeLessThan(1e-9);
    expect(result.equity[result.equity.length - 1]).toBeGreaterThan(100_000);
  });

  it('loses when the ranking is inverted and is long-only without shorts', () => {
    const inverted = run({ ...CONFIG, invert: true });
    expect(inverted.equity[inverted.equity.length - 1]).toBeLessThan(100_000);
    const records: RebalanceRecord[] = [];
    run({ ...CONFIG, side: 'LO' }, records);
    expect(records.every((r) => r.short.length === 0)).toBe(true);
  });

  it('builds matched random controls with the same leg sizes', () => {
    const records: RebalanceRecord[] = [];
    run(CONFIG, records);
    const control = runBacktest({
      panel: trendingPanel(80),
      strategy: randomMembershipStrategy('xs', CONFIG, records, 11),
      costs: { takerFeeBps: 0, slippageBps: 0 },
      sizing: { mode: 'fixed', rebalanceBand: 0 },
      rebalanceAt: weeklySchedule(1, 0),
    });
    for (const record of records.filter((r) => r.long.length > 0)) {
      const t = record.index + 1;
      const w = ['A', 'B', 'C', 'D', 'E', 'F'].map((s) => control.weights[s][t]);
      expect(w.filter((x) => x > 0)).toHaveLength(record.long.length);
      expect(w.filter((x) => x < 0)).toHaveLength(record.short.length);
    }
  });

  it('equal-weights the eligible universe for the benchmark', () => {
    const result = runBacktest({
      panel: trendingPanel(30),
      strategy: eligibleUniverseLong('ew', CONFIG),
      costs: { takerFeeBps: 0, slippageBps: 0 },
      sizing: { mode: 'fixed', rebalanceBand: 0 },
      rebalanceAt: weeklySchedule(1, 0),
    });
    const t = result.weights.A.findIndex((w) => w > 0);
    expect(t).toBeGreaterThan(0);
    expect(result.weights.A[t]).toBeCloseTo(1 / 6, 10);
  });
});
