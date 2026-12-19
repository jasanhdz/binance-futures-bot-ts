import { describe, expect, it } from 'vitest';
import { seededRandom } from '../lib/stats';
import { DAY_MS } from '../backtest/bars';
import { runBacktest } from '../backtest/engine';
import { trendStrategy } from '../backtest/strategies';
import { panelFromCloses } from '../backtest/testing';
import { ENS_1D_LS } from '../backtest/trendCandidate';
import {
  FEATURE_COUNT,
  type FeatureInput,
  LABEL_HORIZON,
  type TimedSeries,
  computeFeatures,
  computeLabel,
} from './features';
import { auc, brier, fitLogistic, fitStumps, logLoss } from './models';
import {
  EMBARGO,
  LOGISTIC_SPEC,
  STUMPS_SPEC,
  type Sample,
  buildSamples,
  fitStandardizer,
  multiplierFor,
  purgedTraining,
  shiftedMultipliers,
  tercileThresholds,
  walkForward,
} from './walkforward';

function syntheticClassification(n: number, seed: number): { rows: Float64Array[]; y: number[] } {
  const random = seededRandom(seed);
  const rows: Float64Array[] = [];
  const y: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = random() * 4 - 2;
    const b = random() * 4 - 2;
    const p = 1 / (1 + Math.exp(-(0.5 + 1.5 * a - 1 * b)));
    rows.push(Float64Array.from([a, b]));
    y.push(random() < p ? 1 : 0);
  }
  return { rows, y };
}

describe('models', () => {
  it('fits a deterministic L2 logistic regression close to the true coefficients', () => {
    const { rows, y } = syntheticClassification(4000, 7);
    const a = fitLogistic(rows, y, 1);
    const b = fitLogistic(rows, y, 1);
    expect(a.coefficients).toEqual(b.coefficients);
    expect(a.intercept).toBe(b.intercept);
    expect(a.intercept).toBeCloseTo(0.5, 0);
    expect(a.coefficients[0]).toBeCloseTo(1.5, 0);
    expect(a.coefficients[1]).toBeCloseTo(-1, 0);
    // Stronger L2 shrinks the slopes.
    const shrunk = fitLogistic(rows, y, 10_000);
    expect(Math.abs(shrunk.coefficients[0])).toBeLessThan(Math.abs(a.coefficients[0]));
  });

  it('fits deterministic boosted stumps that beat the constant model', () => {
    const { rows, y } = syntheticClassification(3000, 3);
    const a = fitStumps(rows, y, { rounds: 50 });
    const b = fitStumps(rows, y, { rounds: 50 });
    expect(a.stumps).toEqual(b.stumps);
    const rate = y.reduce((s, v) => s + v, 0) / y.length;
    const constant = logLoss(
      y.map(() => rate),
      y,
    );
    expect(logLoss(rows.map(a.predict), y)).toBeLessThan(constant - 0.05);
  });

  it('computes AUC and Brier on known cases', () => {
    expect(auc([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1])).toBe(1);
    expect(auc([0.5, 0.5], [0, 1])).toBe(0.5);
    expect(brier([1, 0], [1, 1])).toBe(0.5);
  });
});

describe('standardizer and multipliers', () => {
  it('imputes missing values to the training mean (0 after scaling) and clips', () => {
    const scaler = fitStandardizer([[1], [3], [Number.NaN]]);
    expect(scaler.mean[0]).toBe(2);
    expect(scaler.transform([Number.NaN])[0]).toBe(0);
    expect(scaler.transform([1000])[0]).toBe(5);
  });

  it('maps probabilities to {0, 0.5, 1} by training terciles', () => {
    const { low, high } = tercileThresholds([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]);
    expect(multiplierFor(0.15, low, high)).toBe(0);
    expect(multiplierFor(0.4, low, high)).toBe(0.5);
    expect(multiplierFor(0.65, low, high)).toBe(1);
  });

  it('circular shift keeps each symbol multiset of multipliers', () => {
    const m = { A: Float64Array.from({ length: 200 }, (_, i) => [0, 0.5, 1][i % 3]) };
    const shifted = shiftedMultipliers(m, ['A'], 50, 179, 9);
    const sort = (x: Float64Array): number[] => Array.from(x).sort();
    expect(sort(shifted.A)).toEqual(sort(m.A));
    expect(Array.from(shifted.A.subarray(0, 50))).toEqual(Array.from(m.A.subarray(0, 50)));
    expect(Array.from(shifted.A)).not.toEqual(Array.from(m.A));
  });
});

/** A toy daily input: two symbols with random-walk closes, opens = previous close. */
function toyInput(n: number): FeatureInput {
  const random = seededRandom(11);
  const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
  const close: Record<string, Float64Array> = {};
  const open: Record<string, Float64Array> = {};
  const signal: Record<string, Float64Array> = {};
  const weight: Record<string, Float64Array> = {};
  const funding: Record<string, TimedSeries> = {};
  const openInterest: Record<string, TimedSeries> = {};
  const start = Date.UTC(2021, 0, 1);
  const closeTimeMs = Float64Array.from({ length: n }, (_, t) => start + (t + 1) * DAY_MS);
  for (const symbol of symbols) {
    const c = new Float64Array(n);
    const o = new Float64Array(n);
    let price = 100;
    for (let t = 0; t < n; t += 1) {
      o[t] = price;
      price *= 1 + (random() - 0.48) * 0.06;
      c[t] = price;
    }
    close[symbol] = c;
    open[symbol] = o;
    signal[symbol] = Float64Array.from({ length: n }, (_, t) => (t < 100 ? 0 : Math.sin(t / 15)));
    weight[symbol] = Float64Array.from(signal[symbol], (s) => s * 0.3);
    const times: number[] = [];
    const rates: number[] = [];
    for (let k = 0; k < n * 3; k += 1) {
      times.push(start + k * 8 * 3_600_000);
      rates.push((random() - 0.4) * 0.0004);
    }
    funding[symbol] = { timeMs: times, value: rates };
    const oiTimes: number[] = [];
    const oiValues: number[] = [];
    for (let t = 200; t < n; t += 1) {
      oiTimes.push(closeTimeMs[t] - 300_000);
      oiValues.push(1000 + t + random() * 50);
    }
    openInterest[symbol] = { timeMs: oiTimes, value: oiValues };
  }
  return {
    symbols,
    btcSymbol: 'BTCUSDT',
    closeTimeMs,
    open,
    close,
    firstIndex: { BTCUSDT: 0, ETHUSDT: 0, SOLUSDT: 30 },
    funding,
    openInterest,
    signal,
    weight,
  };
}

/** The same input with every series cut after bar t (and events after its close). */
function truncate(input: FeatureInput, t: number): FeatureInput {
  const cutBars = (r: Readonly<Record<string, ArrayLike<number>>>): Record<string, Float64Array> =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => [k, Float64Array.from(v).subarray(0, t + 1)]),
    );
  const closeMs = input.closeTimeMs[t];
  const cutEvents = (r: Readonly<Record<string, TimedSeries>>): Record<string, TimedSeries> =>
    Object.fromEntries(
      Object.entries(r).map(([k, v]) => {
        const keep = Array.from(v.timeMs).filter((time) => time <= closeMs).length;
        return [
          k,
          {
            timeMs: Array.from(v.timeMs).slice(0, keep),
            value: Array.from(v.value).slice(0, keep),
          },
        ];
      }),
    );
  return {
    ...input,
    closeTimeMs: Float64Array.from(input.closeTimeMs).subarray(0, t + 1),
    open: cutBars(input.open),
    close: cutBars(input.close),
    signal: cutBars(input.signal),
    weight: cutBars(input.weight),
    funding: cutEvents(input.funding),
    openInterest: cutEvents(input.openInterest),
  };
}

describe('features and labels', () => {
  const input = toyInput(400);

  it('has no look-ahead: truncating every input after t leaves the features unchanged', () => {
    let checked = 0;
    for (const t of [120, 205, 250, 333, 398]) {
      for (const symbol of input.symbols) {
        const full = computeFeatures(input, t, symbol);
        const cut = computeFeatures(truncate(input, t), t, symbol);
        expect(cut).toEqual(full);
        if (full) {
          expect(full).toHaveLength(FEATURE_COUNT);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(5);
  });

  it('marks open interest missing before it exists and present after', () => {
    const t = 150;
    const symbol = input.symbols.find((s) => input.weight[s][t] !== 0)!;
    expect(Number.isNaN(computeFeatures(input, t, symbol)![8])).toBe(true);
    const later = 300;
    const s2 = input.symbols.find((s) => input.weight[s][later] !== 0)!;
    expect(Number.isFinite(computeFeatures(input, later, s2)![8])).toBe(true);
  });

  it('labels the net return from the open of t+1 to the close of t+H with funding and costs', () => {
    const t = 200;
    const symbol = 'ETHUSDT';
    const label = computeLabel(input, t, symbol, -1)!;
    const gross = -(input.close[symbol][t + LABEL_HORIZON] / input.open[symbol][t + 1] - 1);
    let funding = 0;
    const f = input.funding[symbol];
    for (let i = 0; i < f.timeMs.length; i += 1) {
      if (f.timeMs[i] > input.closeTimeMs[t] && f.timeMs[i] <= input.closeTimeMs[t + 10]) {
        funding += f.value[i];
      }
    }
    expect(label.net).toBeCloseTo(gross + funding - 0.0016, 12);
    expect(label.windowStart).toBe(t + 1);
    expect(label.windowEnd).toBe(t + LABEL_HORIZON);
    expect(computeLabel(input, 395, symbol, 1)).toBeUndefined();
  });
});

describe('purged walk-forward', () => {
  const input = toyInput(700);
  const samples = buildSamples(input, 100, 699);
  const folds = [400, 500, 600];

  it('keeps every training label window clear of the test windows by the embargo', () => {
    for (let k = 0; k < folds.length; k += 1) {
      const t0 = folds[k];
      const t1 = folds[k + 1] ?? 700;
      const train = purgedTraining(samples, t0);
      const test = samples.filter((s: Sample) => s.t >= t0 && s.t < t1);
      expect(train.length).toBeGreaterThan(0);
      const firstTestWindow = Math.min(...test.map((s) => s.t + 1));
      for (const s of train) {
        const end = s.label!.windowEnd;
        // No overlap with any test label window [t+1, t+H] …
        for (const u of test)
          expect(end < u.t + 1 || s.label!.windowStart > u.t + LABEL_HORIZON).toBe(true);
        // … and at least the embargo between them.
        expect(firstTestWindow - end).toBeGreaterThan(EMBARGO);
        expect(s.t).toBeLessThan(t0);
      }
      // The purge is tight: the last allowed decision bar is t0 − H − E.
      expect(Math.max(...train.map((s) => s.t))).toBe(t0 - LABEL_HORIZON - EMBARGO);
    }
  });

  it('is deterministic and the shuffled-label control changes the multipliers', () => {
    for (const spec of [LOGISTIC_SPEC, STUMPS_SPEC]) {
      const a = walkForward(spec, samples, input.symbols, 700, folds, 699);
      const b = walkForward(spec, samples, input.symbols, 700, folds, 699);
      expect(a.predictions.map((p) => p.p)).toEqual(b.predictions.map((p) => p.p));
      const c = walkForward(spec, samples, input.symbols, 700, folds, 699, { shuffleSeed: 1 });
      expect(c.predictions.map((p) => p.p)).not.toEqual(a.predictions.map((p) => p.p));
      // Multipliers only change inside the test folds.
      for (const symbol of input.symbols) {
        expect(Array.from(a.multipliers[symbol].subarray(0, 400)).every((m) => m === 1)).toBe(true);
      }
      for (const fold of a.folds)
        expect(fold.lastTrainLabelEnd).toBeLessThanOrEqual(fold.t0 - EMBARGO);
    }
  });
});

describe('engine weight overlay', () => {
  const closes = Array.from(
    { length: 260 },
    (_, i) => 100 * Math.exp(0.003 * i + 0.05 * Math.sin(i / 9)),
  );
  const panel = panelFromCloses(
    { A: closes, B: closes.map((c, i) => c * (1 + 0.02 * Math.cos(i / 5))) },
    DAY_MS,
  );
  const strategy = trendStrategy('ens', ENS_1D_LS.rules, false);
  const sizing = ENS_1D_LS.sizing;

  it('reproduces the base exactly with multiplier 1 and goes flat with 0', () => {
    const base = runBacktest({ panel, strategy, sizing });
    const ones = runBacktest({
      panel,
      strategy,
      sizing,
      weightOverlay: (_t, w) => {
        for (const s of Object.keys(w)) w[s] *= 1;
      },
    });
    expect(Array.from(ones.equity)).toEqual(Array.from(base.equity));
    expect(base.trades.length).toBeGreaterThan(0);
    const zero = runBacktest({
      panel,
      strategy,
      sizing,
      weightOverlay: (_t, w) => {
        for (const s of Object.keys(w)) w[s] = 0;
      },
    });
    expect(zero.trades).toHaveLength(0);
    expect(zero.equity[zero.equity.length - 1]).toBe(100_000);
  });
});
