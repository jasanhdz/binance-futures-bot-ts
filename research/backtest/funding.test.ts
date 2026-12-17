import { describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS } from './bars';
import { type FundingHistory, type Strategy, type StrategyContext, runBacktest } from './engine';
import {
  alwaysOnDecider,
  cashCarryDecider,
  emptyRecorder,
  fundingFilterStrategy,
  fundingWindowCovered,
  hedgeStrategy,
  matrixDecider,
  maskedStrategy,
  randomXsWeights,
  spotSymbol,
  trailingFundingSum,
  xsCarryStrategy,
} from './funding';
import { panelFromCloses } from './testing';

const T0 = Date.UTC(2024, 0, 1);
const ZERO_COSTS = { takerFeeBps: 0, slippageBps: 0 };
const FIXED = { mode: 'fixed' as const, rebalanceBand: 0 };

function history(events: readonly [number, number][]): FundingHistory {
  return {
    length: events.length,
    timeMs: Float64Array.from(events.map(([t]) => t)),
    rate: Float64Array.from(events.map(([, r]) => r)),
  };
}

/** Funding every 8h from T0 with a rate given by `rate(timeMs)`. */
function eightHourly(days: number, rate: (timeMs: number) => number) {
  const events = [];
  for (let t = T0 + 8 * HOUR_MS; t <= T0 + days * DAY_MS; t += 8 * HOUR_MS) {
    events.push({ timeMs: t, rate: rate(t) });
  }
  return events;
}

function constant(weights: Record<string, number>): Strategy {
  return { name: 'const', create: () => () => weights };
}

describe('funding visibility (no look-ahead)', () => {
  it('exposes only events with timestamp <= the current bar close', () => {
    const panel = panelFromCloses({ A: [100, 100, 100, 100, 100] }, DAY_MS);
    // Events at every bar close plus one hour later; the later ones must stay hidden.
    const events = [];
    for (let i = 1; i <= 5; i += 1) {
      events.push({ timeMs: T0 + i * DAY_MS, rate: i / 1000 });
      events.push({ timeMs: T0 + i * DAY_MS + HOUR_MS, rate: -1 });
    }
    const seen: { close: number; last: number; lastRate: number; count: number }[] = [];
    const probe: Strategy = {
      name: 'probe',
      create: () => (context: StrategyContext) => {
        const f = context.funding('A');
        seen.push({
          close: context.closeTimeMs,
          last: f.timeMs[f.length - 1],
          lastRate: f.rate[f.length - 1],
          count: f.length,
        });
        // The view ends at the close: reading past it gives undefined.
        expect(f.rate[f.length]).toBeUndefined();
        return {};
      },
    };
    runBacktest({ panel, funding: { A: events }, strategy: probe, costs: ZERO_COSTS });
    expect(seen).toHaveLength(4);
    seen.forEach((s, i) => {
      expect(s.last).toBe(s.close); // the event AT the close is published and visible
      expect(s.lastRate).toBe((i + 1) / 1000);
      expect(s.count).toBe(2 * i + 1); // never the +1h event of this bar
    });
  });

  it('acts on a funding change only from the next bar open', () => {
    const closes = Array.from({ length: 12 }, () => 100);
    const panel = panelFromCloses({ A: closes, B: closes, C: closes }, DAY_MS);
    // A has the highest funding until bar 5 opens; every event inside bar 5 (published at
    // 5d+8h, 5d+16h and at the close 6d) makes it the lowest.
    const flip = T0 + 5 * DAY_MS + 8 * HOUR_MS;
    const funding = {
      A: eightHourly(12, (t) => (t < flip ? 0.003 : -0.003)),
      B: eightHourly(12, () => 0.001),
      C: eightHourly(12, () => 0.0005),
    };
    const result = runBacktest({
      panel,
      funding,
      strategy: xsCarryStrategy('xs', { lookbackDays: 1, grossWeight: 1, fraction: 1 / 3 }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    // Weights are applied at the open of t+1 from the decision at the close of t.
    expect(result.weights.A[5]).toBeCloseTo(-0.5); // decided at close 4: A highest → short
    // Bar 5 already holds the short although its events are negative: they were not
    // published at the close of bar 4. The close of bar 5 sees them → A lowest → long.
    expect(result.weights.A[6]).toBeCloseTo(0.5);
    expect(result.weights.B[6]).toBeCloseTo(-0.5);
  });
});

describe('trailing funding', () => {
  it('sums the window (end − N days, end] and checks coverage', () => {
    const f = history([
      [T0, 1],
      [T0 + 8 * HOUR_MS, 2],
      [T0 + DAY_MS, 4],
      [T0 + DAY_MS + 8 * HOUR_MS, 8],
    ]);
    expect(trailingFundingSum(f, T0 + DAY_MS, 1)).toBe(6); // excludes T0, includes the end
    expect(trailingFundingSum(f, T0 + DAY_MS + 8 * HOUR_MS, 1)).toBe(12);
    expect(fundingWindowCovered(f, T0 + DAY_MS, 1)).toBe(true);
    expect(fundingWindowCovered(f, T0 + DAY_MS, 3)).toBe(false);
    expect(fundingWindowCovered(history([]), T0, 1)).toBe(false);
  });
});

describe('cross-sectional carry', () => {
  const closes = Array.from({ length: 6 }, () => 100);
  const symbols = ['A', 'B', 'C', 'D', 'E', 'F'];
  const panel = panelFromCloses(Object.fromEntries(symbols.map((s) => [s, closes])), DAY_MS);
  const funding = Object.fromEntries(
    symbols.map((s, i) => [s, eightHourly(6, () => (i - 2) / 10_000)]),
  );

  it('shorts the highest funding and longs the lowest, dollar-neutral', () => {
    const eligible = emptyRecorder(symbols, panel.openTimeMs.length);
    const result = runBacktest({
      panel,
      funding,
      strategy: xsCarryStrategy('xs', {
        lookbackDays: 1,
        grossWeight: 1,
        fraction: 1 / 3,
        eligibleRecorder: eligible,
      }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    const t = 3;
    expect(result.weights.A[t]).toBeCloseTo(0.25);
    expect(result.weights.B[t]).toBeCloseTo(0.25);
    expect(result.weights.E[t]).toBeCloseTo(-0.25);
    expect(result.weights.F[t]).toBeCloseTo(-0.25);
    expect(result.weights.C[t]).toBe(0);
    expect(result.netExposure[t]).toBeCloseTo(0);
    expect(eligible.A[1]).toBe(1);
  });

  it('the inverted control takes the opposite book', () => {
    const result = runBacktest({
      panel,
      funding,
      strategy: xsCarryStrategy('xs', {
        lookbackDays: 1,
        grossWeight: 1,
        fraction: 1 / 3,
        inverted: true,
      }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    expect(result.weights.A[3]).toBeCloseTo(-0.25);
    expect(result.weights.F[3]).toBeCloseTo(0.25);
  });

  it('shorts collect positive funding and longs collect negative funding', () => {
    const result = runBacktest({
      panel,
      funding,
      strategy: xsCarryStrategy('xs', { lookbackDays: 1, grossWeight: 1, fraction: 1 / 3 }),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    // Prices are flat: all PnL is funding, and it is received (negative paid).
    const paid = result.barFunding.reduce((a, b) => a + b, 0);
    expect(paid).toBeLessThan(0);
    expect(result.equity[result.equity.length - 1]).toBeCloseTo(100_000 - paid, 6);
  });
});

describe('random cross-section control', () => {
  it('keeps leg sizes, weights and at most the real number of replacements', () => {
    const symbols = ['A', 'B', 'C', 'D', 'E', 'F'];
    const n = 30;
    const weights: Record<string, Float64Array> = {};
    const eligible: Record<string, Float64Array> = {};
    for (const s of symbols) {
      weights[s] = new Float64Array(n).fill(0);
      eligible[s] = new Float64Array(n).fill(1);
    }
    for (let t = 0; t < n; t += 1) {
      const shift = Math.floor(t / 10);
      weights[symbols[shift % 6]][t] = 0.25;
      weights[symbols[(shift + 1) % 6]][t] = 0.25;
      weights[symbols[(shift + 3) % 6]][t] = -0.25;
      weights[symbols[(shift + 4) % 6]][t] = -0.25;
    }
    const random = randomXsWeights(weights, eligible, 7);
    let changes = 0;
    for (let t = 0; t < n; t += 1) {
      const longs = symbols.filter((s) => random[s][t] > 0);
      const shorts = symbols.filter((s) => random[s][t] < 0);
      expect(longs).toHaveLength(2);
      expect(shorts).toHaveLength(2);
      for (const s of [...longs, ...shorts]) expect(Math.abs(random[s][t])).toBe(0.25);
      if (t > 0) {
        changes += symbols.filter((s) => random[s][t] > 0 && !(random[s][t - 1] > 0)).length;
      }
    }
    // The real book replaces 1 long and 1 short at t = 10 and t = 20.
    expect(changes).toBeLessThanOrEqual(2);
    expect(randomXsWeights(weights, eligible, 7)).toEqual(random); // deterministic
  });
});

describe('funding filter', () => {
  const closes = Array.from({ length: 6 }, () => 100);
  const panel = panelFromCloses({ A: closes, B: closes }, DAY_MS);
  // A: +0.1 % every 8h ≈ 110 % annualized; B: −0.1 % every 8h.
  const funding = { A: eightHourly(6, () => 0.001), B: eightHourly(6, () => -0.001) };
  const longBoth = constant({ A: 1, B: 1 });
  const shortBoth = constant({ A: -1, B: -1 });

  const weightsOf = (strategy: Strategy) =>
    runBacktest({ panel, funding, strategy, costs: ZERO_COSTS, sizing: FIXED }).weights;

  it('skips longs with extreme positive funding and shorts with extreme negative funding', () => {
    const opts = { lookbackDays: 1, thresholdAnnual: 0.5, action: 'skip' as const };
    const longs = weightsOf(fundingFilterStrategy('f', longBoth, opts));
    expect(longs.A[3]).toBe(0);
    expect(longs.B[3]).toBe(1);
    const shorts = weightsOf(fundingFilterStrategy('f', shortBoth, opts));
    expect(shorts.A[3]).toBe(-1);
    expect(shorts.B[3]).toBe(0);
  });

  it('halves instead of skipping, and the inverted control filters the receivers', () => {
    const half = weightsOf(
      fundingFilterStrategy('f', longBoth, {
        lookbackDays: 1,
        thresholdAnnual: 0.5,
        action: 'half',
      }),
    );
    expect(half.A[3]).toBe(0.5);
    const mask = emptyRecorder(['A', 'B'], panel.openTimeMs.length);
    const inverted = weightsOf(
      fundingFilterStrategy('f', longBoth, {
        lookbackDays: 1,
        thresholdAnnual: 0.5,
        action: 'skip',
        inverted: true,
        maskRecorder: mask,
      }),
    );
    expect(inverted.A[3]).toBe(1);
    expect(inverted.B[3]).toBe(0);
    expect(mask.B[2]).toBe(1);
    expect(mask.A[2]).toBe(0);
    // Replaying the recorded mask reproduces the filtered book.
    const replay = weightsOf(maskedStrategy('m', longBoth, mask, 'skip'));
    expect(Array.from(replay.B)).toEqual(Array.from(inverted.B));
  });
});

describe('cash-and-carry hedge', () => {
  const perp = [100, 100, 110, 120, 120, 120, 120, 120];
  const spot = [100, 100, 110, 120, 120, 120, 120, 120];
  const panel = panelFromCloses({ A: perp, [spotSymbol('A')]: spot }, DAY_MS);
  const funding = { A: eightHourly(8, () => 0.0003) }; // ≈ 33 % annualized

  it('holds spot +h and perp −h, pays both fee schedules and receives funding', () => {
    const result = runBacktest({
      panel,
      funding,
      strategy: hedgeStrategy(
        'cc',
        { bases: ['A'], lookbackDays: 1, capitalPerNotional: 1.5 },
        alwaysOnDecider,
      ),
      costs: { takerFeeBps: 5, slippageBps: 0, takerFeeBpsBySymbol: { [spotSymbol('A')]: 10 } },
      sizing: FIXED,
    });
    expect(result.weights[spotSymbol('A')][1]).toBeCloseTo(1 / 1.5);
    expect(result.weights.A[1]).toBeCloseTo(-1 / 1.5);
    // Entry at the open of bar 1: fees = h·(10 + 5) bps on 100 000.
    expect(result.barFees[1]).toBeCloseTo(((100_000 / 1.5) * 15) / 10_000, 6);
    // Identical legs: the price PnL cancels; the short perp receives funding.
    const gross = result.barGrossPnl.reduce((a, b) => a + b, 0);
    expect(Math.abs(gross)).toBeLessThan(1e-6);
    expect(result.barFunding.reduce((a, b) => a + b, 0)).toBeLessThan(0);
    for (const exposure of result.netExposure) expect(Math.abs(exposure)).toBeLessThan(1e-9);
  });

  it('switches on above the entry threshold and off below the exit threshold', () => {
    const rates = eightHourly(8, (t) => (t <= T0 + 3 * DAY_MS ? 0.0003 : 0.00005));
    const state = emptyRecorder(['A'], panel.openTimeMs.length);
    runBacktest({
      panel,
      funding: { A: rates },
      strategy: hedgeStrategy(
        'cc',
        { bases: ['A'], lookbackDays: 1, capitalPerNotional: 1.5, stateRecorder: state },
        cashCarryDecider(1, 0.2, 0.1),
      ),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    // Bars 0–2: ≈ 33 % > 20 % → on; from bar 3 the trailing day holds 5.5 % < 10 % → off.
    expect(Array.from(state.A.slice(0, 6))).toEqual([1, 1, 1, 0, 0, 0]);
  });

  it('replays an on/off matrix (random on/off control)', () => {
    const matrix = { A: Float64Array.from([0, 0, 1, 1, 0, 0, 0, 0]) };
    const result = runBacktest({
      panel,
      funding,
      strategy: hedgeStrategy(
        'cc',
        { bases: ['A'], lookbackDays: 1, capitalPerNotional: 1.5 },
        matrixDecider(matrix),
      ),
      costs: ZERO_COSTS,
      sizing: FIXED,
    });
    expect(result.weights.A[3]).toBeCloseTo(-1 / 1.5);
    expect(result.weights.A[5]).toBe(0);
  });
});
