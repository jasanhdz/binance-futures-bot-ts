import { describe, expect, it } from 'vitest';
import {
  direction,
  evaluateTrendCriteria,
  evaluateXsCriteria,
  monitorWindows,
  monthsUntilC1,
  requiredPositiveYears,
  sliceWindow,
  tally,
} from './criteria';
import { combineRiskBalanced, positiveYearsIn, seriesWindowSummary } from './candidates';

describe('monitor windows', () => {
  it('has no post-study window at the end of the studies', () => {
    const w = monitorWindows('2026-11');
    expect(w.live).toMatchObject({ from: '2024-01-01', to: '2026-11-30' });
    expect(w.post).toBeUndefined();
  });

  it('adds the post-study window from 2026-12 once there is new data', () => {
    const w = monitorWindows('2027-02');
    expect(w.live).toMatchObject({ from: '2024-01-01', to: '2027-02-28' });
    expect(w.post).toMatchObject({ id: 'post', from: '2026-12-01', to: '2027-02-28' });
    expect(monitorWindows('2028-02').live.to).toBe('2028-02-29');
  });

  it('slices day-indexed series inclusively', () => {
    const days = ['2026-11-30', '2026-12-01', '2026-12-31', '2027-01-01'];
    expect(sliceWindow(days, [1, 2, 3, 4], { from: '2026-12-01', to: '2026-12-31' })).toEqual({
      days: ['2026-12-01', '2026-12-31'],
      values: [2, 3],
    });
  });

  it('counts positive calendar years inside a window only', () => {
    const daily = new Map([
      ['2023-12-31', 0.5],
      ['2024-03-01', 0.1],
      ['2024-04-01', -0.05],
      ['2025-02-01', -0.02],
      ['2026-06-01', 0.01],
    ]);
    expect(positiveYearsIn(daily, { from: '2024-01-01', to: '2026-11-30' })).toEqual({
      years: 3,
      positive: 2,
    });
  });
});

describe('pre-registered criteria', () => {
  const trendBase = {
    meanLow: 0.01,
    randomPercentile: 0.96,
    maxDrawdown: 0.2,
    subsetTotalReturn: 0.1,
    costShareOfGross: 0.2,
    isSharpe: 1,
  };

  it('passes all trend criteria C1–C6 only when every threshold is met', () => {
    expect(tally(evaluateTrendCriteria(trendBase))).toEqual({
      passed: 6,
      total: 6,
      allPass: true,
      failed: [],
    });
    const failing = evaluateTrendCriteria({
      meanLow: -0.046,
      randomPercentile: 0.94,
      maxDrawdown: 0.35,
      subsetTotalReturn: 0,
      costShareOfGross: Number.NaN,
      isSharpe: 0,
    });
    expect(tally(failing).failed).toEqual(['C1', 'C2', 'C3', 'C4', 'C5', 'C6']);
  });

  it('evaluates the funding criteria C1–C5 with the 2-of-3-years rule', () => {
    const xs = {
      meanLow: 0.043,
      randomPercentile: 0.995,
      maxDrawdown: 0.14,
      tradingCostShare: 0.318,
      positiveYears: 2,
      years: 3,
      isSharpe: 1.04,
    };
    const result = tally(evaluateXsCriteria(xs));
    expect(result).toMatchObject({ passed: 4, total: 5, failed: ['C4'] });
    expect(tally(evaluateXsCriteria({ ...xs, tradingCostShare: 0.29 })).allPass).toBe(true);
    expect(tally(evaluateXsCriteria({ ...xs, positiveYears: 1 })).failed).toContain('C5');
    expect(tally(evaluateXsCriteria({ ...xs, isSharpe: -0.1 })).failed).toContain('C5');
    expect(requiredPositiveYears(3)).toBe(2);
    expect(requiredPositiveYears(4)).toBe(3);
    expect(requiredPositiveYears(1)).toBe(1);
  });
});

describe('months until C1', () => {
  it('reproduces the trend study power argument (~18 more months at Sharpe 0.97)', () => {
    const months = monthsUntilC1(
      { estimate: 0.218, low: -0.046, high: 0.49, blocks: 35, n: 1065 },
      1065,
    );
    expect(months).toBeGreaterThanOrEqual(16);
    expect(months).toBeLessThanOrEqual(20);
  });

  it('is 0 when C1 already passes and null when the mean is not positive', () => {
    expect(monthsUntilC1({ estimate: 0.2, low: 0.04, high: 0.39, blocks: 35, n: 1065 }, 1065)).toBe(
      0,
    );
    expect(
      monthsUntilC1({ estimate: -0.01, low: -0.2, high: 0.18, blocks: 35, n: 1065 }, 1065),
    ).toBeNull();
    expect(
      monthsUntilC1({ estimate: 0.1, low: Number.NaN, high: Number.NaN, blocks: 1, n: 20 }, 20),
    ).toBeNull();
  });
});

describe('direction', () => {
  it('uses criteria passed first, then a 1 pp move of the C1 lower bound', () => {
    expect(direction({ passed: 5, meanLow: -0.04 }, undefined)).toBe('línea base');
    expect(direction({ passed: 6, meanLow: 0.01 }, { passed: 5, meanLow: -0.04 })).toBe(
      'se acerca',
    );
    expect(direction({ passed: 4, meanLow: 0.01 }, { passed: 5, meanLow: -0.04 })).toBe('se aleja');
    expect(direction({ passed: 5, meanLow: -0.02 }, { passed: 5, meanLow: -0.04 })).toBe(
      'se acerca',
    );
    expect(direction({ passed: 5, meanLow: -0.06 }, { passed: 5, meanLow: -0.04 })).toBe(
      'se aleja',
    );
    expect(direction({ passed: 5, meanLow: -0.045 }, { passed: 5, meanLow: -0.04 })).toBe(
      'sin cambios',
    );
  });
});

describe('risk-balanced combination', () => {
  const days = Array.from({ length: 120 }, (_, i) =>
    new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10),
  );

  it('weights the calmer sleeve more once there is enough history', () => {
    const a = new Map(days.map((d, i) => [d, i % 2 === 0 ? 0.02 : -0.02]));
    const b = new Map(days.map((d, i) => [d, i % 2 === 0 ? 0.005 : -0.005]));
    const combined = combineRiskBalanced(a, b);
    expect(combined.get(days[0])).toBeCloseTo(0.5 * 0.02 + 0.5 * 0.005);
    // After 20 days: weights 1/σ → a gets 0.2, b gets 0.8 (σa = 4σb).
    expect(combined.get(days[30])).toBeCloseTo(0.2 * 0.02 + 0.8 * 0.005);
  });

  it('summarizes a window of the combined series', () => {
    const a = new Map(days.map((d, i) => [d, 0.001 + (i % 3 === 0 ? 0.01 : -0.004)]));
    const b = new Map(days.map((d, i) => [d, 0.001 + (i % 4 === 0 ? -0.006 : 0.002)]));
    const combined = combineRiskBalanced(a, b);
    const summary = seriesWindowSummary(combined, a, b, {
      id: 'live',
      label: 'OOS vivo',
      from: '2024-02-01',
      to: '2024-03-31',
    });
    expect(summary?.days).toBe(60);
    expect(summary?.totalReturn).toBeGreaterThan(0);
    expect(Number.isFinite(summary?.sharpe)).toBe(true);
    expect(
      seriesWindowSummary(combined, a, b, {
        id: 'post',
        label: 'Post-estudio',
        from: '2030-01-01',
        to: '2030-01-31',
      }),
    ).toBeUndefined();
  });
});
