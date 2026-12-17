import { describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS } from './bars';
import { type BacktestResult, runBacktest } from './engine';
import {
  annualizedSharpe,
  annualizedSortino,
  dailyEquity,
  drawdownStats,
  periodMetrics,
  periodReturns,
  yearlyBreakdown,
} from './metrics';
import { panelFromCloses } from './testing';

/** Minimal result with a given daily equity path (one bar per day, no trades). */
function fakeResult(equity: number[], start = Date.UTC(2024, 0, 1)): BacktestResult {
  const n = equity.length;
  const zeros = new Float64Array(n);
  return {
    strategy: 'fake',
    symbols: [],
    intervalMs: DAY_MS,
    barsPerYear: 365,
    initialEquity: 100,
    closeTimeMs: Float64Array.from(equity.map((_, i) => start + (i + 1) * DAY_MS)),
    equity: Float64Array.from(equity),
    grossExposure: Float64Array.from(equity.map(() => 1)),
    netExposure: zeros,
    barGrossPnl: zeros,
    barFees: zeros,
    barSlippage: zeros,
    barFunding: zeros,
    barTradedNotional: zeros,
    trades: [],
    signals: {},
    weights: {},
  };
}

describe('return statistics', () => {
  it('annualizes Sharpe and Sortino with 365 days', () => {
    const returns = [0.01, -0.005, 0.01, -0.005];
    const exact = returns.reduce((a, b) => a + b, 0) / 4;
    const sampleSd = Math.sqrt(returns.reduce((a, r) => a + (r - exact) ** 2, 0) / 3);
    expect(annualizedSharpe(returns)).toBeCloseTo((exact / sampleSd) * Math.sqrt(365), 10);
    const downside = Math.sqrt((2 * 0.005 ** 2) / 4);
    expect(annualizedSortino(returns)).toBeCloseTo((exact / downside) * Math.sqrt(365), 10);
    expect(annualizedSharpe([0.01, 0.01])).toBeNaN();
  });

  it('measures max drawdown and its duration', () => {
    const days = ['d0', 'd1', 'd2', 'd3', 'd4', 'd5'];
    const stats = drawdownStats(days, [100, 120, 90, 60, 130, 125]);
    expect(stats.maxDrawdown).toBeCloseTo(0.5, 12);
    expect(stats.peakDay).toBe('d1');
    expect(stats.troughDay).toBe('d3');
    expect(stats.maxDurationDays).toBe(2);
  });
});

describe('daily sampling and periods', () => {
  it('keeps the last equity of each UTC day for intraday bars', () => {
    const closes = [100, 101, 102, 103, 104, 105, 106, 107];
    const panel = panelFromCloses({ A: closes }, 6 * HOUR_MS);
    const result = runBacktest({
      panel,
      strategy: { name: 'flat', create: () => () => ({}) },
      sizing: { mode: 'fixed' },
    });
    const series = dailyEquity(result);
    expect(series.days).toEqual(['2023-12-31', '2024-01-01', '2024-01-02']);
    expect(series.equity).toEqual([100_000, 100_000, 100_000]);
  });

  it('computes CAGR, total return and drawdown on a known path', () => {
    // 365 daily steps from 100 doubling exactly: CAGR = 100 %.
    const factor = 2 ** (1 / 365);
    const equity = Array.from({ length: 365 }, (_, i) => 100 * factor ** (i + 1));
    const result = fakeResult(equity);
    const metrics = periodMetrics(result, '2024-01-01', '2024-12-31', { iterations: 200 });
    expect(metrics.days).toBe(365);
    expect(metrics.totalReturn).toBeCloseTo(1, 9);
    expect(metrics.cagr).toBeCloseTo(1, 9);
    expect(metrics.drawdown.maxDrawdown).toBe(0);
    expect(metrics.costShareOfGross).toBeNaN();
    expect(metrics.timeInMarket).toBe(1);
  });

  it('slices periods with the previous day as the starting equity', () => {
    const result = fakeResult([110, 121, 133.1]);
    const period = periodReturns(dailyEquity(result), '2024-01-02', '2024-01-03');
    expect(period.startEquity).toBe(110);
    expect(period.returns.map((r) => Number(r.toFixed(10)))).toEqual([0.1, 0.1]);
  });

  it('breaks results down by calendar year', () => {
    const equity = Array.from({ length: 400 }, (_, i) => 100 + i);
    const years = yearlyBreakdown(fakeResult(equity, Date.UTC(2023, 11, 1)));
    expect(years.map((y) => y.year)).toEqual(['2023', '2024', '2025']);
    expect(years[0].ret).toBeCloseTo(130 / 100 - 1, 9); // 30 Dec closes of +1
  });
});
