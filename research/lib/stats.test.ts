import { describe, expect, it } from 'vitest';
import {
  blockBootstrapCi,
  blockBootstrapDifferenceCi,
  clusteredMeanTest,
  expectedMaxSharpe,
  holmAdjust,
  mean,
  normalCdf,
  normalQuantile,
  probabilisticSharpe,
  skewKurtosis,
  median,
  multipleTestingNote,
  profitFactor,
  quantile,
  seededRandom,
  summarizeReturns,
  utcDay,
  winRate,
} from './stats';

describe('basic statistics', () => {
  it('computes mean, median and quantiles', () => {
    expect(mean([1, 2, 3, 4])).toBe(2.5);
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(quantile([0, 10], 0.25)).toBe(2.5);
    expect(mean([])).toBeNaN();
  });

  it('computes profit factor and win rate', () => {
    expect(profitFactor([10, -5, 5, -5])).toBe(1.5);
    expect(profitFactor([1, 2])).toBe(Number.POSITIVE_INFINITY);
    expect(profitFactor([])).toBeNaN();
    expect(winRate([1, -1, 0, 2])).toBe(0.5);
  });

  it('derives UTC day blocks', () => {
    expect(utcDay(Date.UTC(2026, 8, 3, 23, 59))).toBe('2026-09-03');
  });
});

describe('seededRandom', () => {
  it('is deterministic and in [0, 1)', () => {
    const a = seededRandom(42);
    const b = seededRandom(42);
    const values = Array.from({ length: 100 }, () => a());
    expect(values).toEqual(Array.from({ length: 100 }, () => b()));
    expect(values.every((value) => value >= 0 && value < 1)).toBe(true);
  });
});

describe('blockBootstrapCi', () => {
  it('brackets the mean and is reproducible', () => {
    const values = Array.from({ length: 200 }, (_, index) => ({
      block: `d${index % 20}`,
      value: (index % 7) - 3,
    }));
    const first = blockBootstrapCi(values, { seed: 7, iterations: 500 });
    const second = blockBootstrapCi(values, { seed: 7, iterations: 500 });
    expect(first).toEqual(second);
    expect(first.low).toBeLessThanOrEqual(first.estimate);
    expect(first.high).toBeGreaterThanOrEqual(first.estimate);
    expect(first.blocks).toBe(20);
  });

  it('is wider when days are internally correlated than an iid view suggests', () => {
    // Each day is a constant: 10 effective observations, not 1000.
    const correlated = Array.from({ length: 1000 }, (_, index) => ({
      block: `d${index % 10}`,
      value: (index % 10) - 4.5,
    }));
    const iid = correlated.map((entry, index) => ({ block: `i${index}`, value: entry.value }));
    const blocked = blockBootstrapCi(correlated, { seed: 1, iterations: 500 });
    const naive = blockBootstrapCi(iid, { seed: 1, iterations: 500 });
    expect(blocked.high - blocked.low).toBeGreaterThan(3 * (naive.high - naive.low));
  });

  it('returns NaN bounds with fewer than two blocks', () => {
    const ci = blockBootstrapCi([{ block: 'a', value: 1 }]);
    expect(ci.estimate).toBe(1);
    expect(ci.low).toBeNaN();
  });
});

describe('blockBootstrapDifferenceCi', () => {
  it('detects a clear positive difference', () => {
    const a = Array.from({ length: 100 }, (_, i) => ({ block: `d${i % 10}`, value: 5 + (i % 3) }));
    const b = Array.from({ length: 100 }, (_, i) => ({ block: `d${i % 10}`, value: i % 3 }));
    const ci = blockBootstrapDifferenceCi(a, b, { seed: 3, iterations: 300 });
    expect(ci.estimate).toBeCloseTo(5, 6);
    expect(ci.low).toBeGreaterThan(4);
  });
});

describe('summarizeReturns / multipleTestingNote', () => {
  it('summarizes expectancy with CI', () => {
    const summary = summarizeReturns(
      [
        { block: 'a', value: 10 },
        { block: 'b', value: -5 },
        { block: 'c', value: 1 },
      ],
      { iterations: 200 },
    );
    expect(summary.n).toBe(3);
    expect(summary.days).toBe(3);
    expect(summary.mean).toBeCloseTo(2);
    expect(summary.profitFactor).toBeCloseTo(11 / 5);
  });

  it('explains family-wise error for grids', () => {
    expect(multipleTestingNote(60)).toContain('60 celdas');
    expect(multipleTestingNote(60)).toContain('95 %');
    expect(multipleTestingNote(1)).toContain('1 hipótesis');
  });
});

describe('Sharpe inference', () => {
  it('normal CDF and quantile are inverse and match known values', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 5);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.01)).toBeCloseTo(-2.326348, 5);
    for (const p of [0.001, 0.2, 0.5, 0.9, 0.999]) {
      expect(normalCdf(normalQuantile(p))).toBeCloseTo(p, 6);
    }
  });

  it('probabilistic Sharpe grows with the sample and is 0.5 at the benchmark', () => {
    const random = seededRandom(3);
    const returns = Array.from({ length: 1000 }, () => 0.001 + (random() - 0.5) * 0.04);
    const psr = probabilisticSharpe(returns, 0);
    expect(psr).toBeGreaterThan(0.5);
    expect(psr).toBeLessThanOrEqual(1);
    const m = mean(returns);
    const sd = Math.sqrt(returns.reduce((a, r) => a + (r - m) ** 2, 0) / 999);
    expect(probabilisticSharpe(returns, m / sd)).toBeCloseTo(0.5, 6);
    const { skew, kurtosis } = skewKurtosis([1, 2, 3, 4, 5]);
    expect(skew).toBeCloseTo(0, 12);
    expect(kurtosis).toBeCloseTo(1.7, 12);
  });

  it('expected max Sharpe of null trials increases with the number of trials', () => {
    expect(expectedMaxSharpe(1, 1)).toBe(0);
    const ten = expectedMaxSharpe(10, 1);
    expect(ten).toBeCloseTo(1.57, 1);
    expect(expectedMaxSharpe(100, 1)).toBeGreaterThan(ten);
    expect(expectedMaxSharpe(10, 4)).toBeCloseTo(2 * ten, 12);
  });
});

describe('holmAdjust', () => {
  it('matches the textbook step-down example', () => {
    // m = 4, sorted p 0.01, 0.02, 0.03, 0.5 -> 0.04, 0.06, 0.06, 0.5
    const adjusted = holmAdjust([0.03, 0.01, 0.5, 0.02]);
    expect(adjusted[1]).toBeCloseTo(0.04, 12);
    expect(adjusted[3]).toBeCloseTo(0.06, 12);
    expect(adjusted[0]).toBeCloseTo(0.06, 12);
    expect(adjusted[2]).toBeCloseTo(0.5, 12);
  });

  it('is monotone, capped at 1 and never below the raw p-value', () => {
    const raw = [0.001, 0.2, 0.04, 0.9, Number.NaN, 0.0001];
    const adjusted = holmAdjust(raw);
    raw.forEach((p, i) => {
      if (Number.isFinite(p)) expect(adjusted[i]).toBeGreaterThanOrEqual(p);
      expect(adjusted[i]).toBeLessThanOrEqual(1);
    });
    expect(adjusted[4]).toBe(1);
    expect(adjusted[5]).toBeLessThanOrEqual(adjusted[0]);
  });

  it('rejects fewer hypotheses than unadjusted testing', () => {
    expect(holmAdjust([0.01, 0.02, 0.03, 0.04]).filter((p) => p < 0.05)).toHaveLength(1);
  });
});

describe('clusteredMeanTest', () => {
  it('equals the i.i.d. test when every observation is its own block', () => {
    const values = [1, 2, 3, 4, 5, 6].map((value, i) => ({ block: `d${i}`, value }));
    const test = clusteredMeanTest(values);
    expect(test.mean).toBeCloseTo(3.5, 12);
    expect(test.standardError).toBeCloseTo(Math.sqrt(17.5 / 5) / Math.sqrt(6), 12);
    expect(test.pOneSided).toBeLessThan(0.01);
  });

  it('does not shrink the error when observations are copied inside their block', () => {
    const base = [1, -0.5, 2, 0.3, 1.1, -0.2].map((value, i) => ({ block: `d${i}`, value }));
    const copied = base.flatMap((v) => [v, v, v]);
    expect(clusteredMeanTest(copied).standardError).toBeCloseTo(
      clusteredMeanTest(base).standardError,
      12,
    );
  });

  it('is undefined with a single block', () => {
    expect(clusteredMeanTest([{ block: 'a', value: 1 }]).pOneSided).toBeNaN();
  });
});
