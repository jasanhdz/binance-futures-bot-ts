import { describe, expect, it } from 'vitest';
import {
  COMBO_TREND_FUNDING_V1,
  comboFingerprint,
  comboSeries,
  comboWeights,
  startComboBook,
  stepComboBook,
} from './ComboTrendFunding';

const day = (dailyReturn: number, grossExposure = 1) => ({ dailyReturn, grossExposure });

describe('combo-trend-funding (pre-registered H6 construction)', () => {
  it('pins the frozen construction', () => {
    expect(COMBO_TREND_FUNDING_V1).toMatchObject({
      startDay: '2026-12-18',
      volLookbackDays: 60,
      minObservations: 20,
      rebalanceCostBps: 8,
    });
    expect(comboFingerprint()).toBe(comboFingerprint({ ...COMBO_TREND_FUNDING_V1 }));
    expect(comboFingerprint()).toBe('d781d8c16e7790c9');
    expect(Object.isFrozen(COMBO_TREND_FUNDING_V1)).toBe(true);
  });

  it('is 50/50 until 20 paired returns, then inverse to the trailing volatility', () => {
    expect(comboWeights({ trend: Array(19).fill(0.01), funding: Array(19).fill(0) })).toEqual({
      trend: 0.5,
      funding: 0.5,
    });
    // σ_T = 2 σ_F → w_T = 1/3.
    const trend = Array.from({ length: 30 }, (_, i) => (i % 2 ? 0.02 : -0.02));
    const funding = trend.map((r) => r / 2);
    const w = comboWeights({ trend, funding });
    expect(w.trend).toBeCloseTo(1 / 3, 12);
    expect(w.trend + w.funding).toBe(1);
    // Zero volatility in a sleeve → 50/50.
    expect(comboWeights({ trend, funding: Array(30).fill(0) })).toEqual({
      trend: 0.5,
      funding: 0.5,
    });
  });

  it('only uses the last 60 paired returns', () => {
    const old = Array.from({ length: 40 }, (_, i) => (i % 2 ? 0.5 : -0.5));
    const recent = Array.from({ length: 60 }, (_, i) => (i % 2 ? 0.01 : -0.01));
    const w = comboWeights({ trend: [...old, ...recent], funding: [...old, ...recent] });
    expect(w.trend).toBeCloseTo(0.5, 12);
  });

  it('charges no cost on the first day and 8 bps of the reallocated gross afterwards', () => {
    const book = startComboBook({ trend: day(0, 1.5), funding: day(0, 1) }, 10_000);
    const first = stepComboBook(book, { trend: day(0.02, 1.5), funding: day(-0.01, 1) });
    expect(first.rebalanceCost).toBe(0);
    expect(first.dailyReturn).toBeCloseTo(0.005, 15);
    expect(book.equity).toBeCloseTo(10_050, 9);
    // Drifted: trend 0.5·1.02/1.005, funding 0.5·0.99/1.005; back to 50/50 next day.
    const dT = (0.5 * 1.02) / 1.005;
    const dF = (0.5 * 0.99) / 1.005;
    const second = stepComboBook(book, { trend: day(0, 1.5), funding: day(0, 1) });
    const expected = ((Math.abs(0.5 - dT) * 1.5 + Math.abs(0.5 - dF) * 1) * 8) / 10_000;
    expect(second.rebalanceCost).toBeCloseTo(expected, 15);
    expect(second.dailyReturn).toBeCloseTo(-expected, 15);
  });

  it('tracks drawdown from the peak', () => {
    const series = comboSeries(
      ['d0', 'd1', 'd2'],
      [day(0, 0), day(0.1, 0), day(-0.2, 0)],
      [day(0, 0), day(0.1, 0), day(-0.2, 0)],
      100,
    );
    expect(series.map((s) => s.equity)).toEqual([100, 110.00000000000001, 88.00000000000001]);
    expect(series[2].step!.drawdown).toBeCloseTo(-0.2, 12);
  });
});
