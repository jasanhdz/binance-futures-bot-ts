import { describe, expect, it } from 'vitest';
import {
  blockBootstrapCi,
  blockBootstrapDifferenceCi,
  mean,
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
