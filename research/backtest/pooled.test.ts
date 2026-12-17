import { describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS } from './bars';
import { runBacktest } from './engine';
import { constantFundingEvents, pooledReturnTest, utcDayOf } from './pooled';
import { buyAndHold } from './strategies';
import { panelFromCloses } from './testing';

const T0 = Date.UTC(2018, 0, 1);

describe('constantFundingEvents', () => {
  it('emits 8h events at 00/08/16 UTC whose rates add up to the annual rate', () => {
    const events = constantFundingEvents(T0 + HOUR_MS, T0 + 365 * DAY_MS - 1, 0.1);
    expect(events[0].timeMs).toBe(T0 + 8 * HOUR_MS);
    expect(new Date(events[1].timeMs).getUTCHours()).toBe(16);
    expect(events).toHaveLength(365 * 3 - 1);
    expect(events[0].rate * 365 * 3).toBeCloseTo(0.1, 12);
  });

  it('rejects intervals that do not divide the day', () => {
    expect(() => constantFundingEvents(T0, T0 + DAY_MS, 0.1, 7)).toThrow();
  });

  it('charges longs and pays shorts in the backtester', () => {
    const panel = panelFromCloses({ A: new Array(11).fill(100) }, DAY_MS, T0);
    const funding = { A: constantFundingEvents(T0, T0 + 11 * DAY_MS, 0.365) };
    const run = (weight: number) =>
      runBacktest({
        panel,
        funding,
        strategy: buyAndHold('h', ['A'], weight, false),
        costs: { takerFeeBps: 0, slippageBps: 0 },
        sizing: { mode: 'fixed', rebalanceBand: 0 },
      });
    const long = run(1);
    const short = run(-1);
    // 9 full days in the position (entry at the open of bar 1, last mark at bar 10) at
    // 0.1 %/day, plus nothing else: prices are flat.
    expect(long.equity[10] / long.initialEquity - 1).toBeCloseTo(-0.01, 4);
    expect(short.equity[10] / short.initialEquity - 1).toBeCloseTo(0.01, 4);
  });
});

describe('pooledReturnTest', () => {
  const segment = (label: string, start: string, values: number[]) => ({
    label,
    days: values.map((_, i) => utcDayOf(Date.parse(`${start}T00:00:00Z`) + i * DAY_MS)),
    returns: values,
  });

  it('pools disjoint periods into one month-block bootstrap', () => {
    const a = segment(
      'a',
      '2018-01-01',
      new Array(90).fill(0).map((_, i) => (i % 2 ? 0.01 : 0)),
    );
    const b = segment(
      'b',
      '2024-01-01',
      new Array(60).fill(0).map((_, i) => (i % 3 ? 0.002 : -0.001)),
    );
    const test = pooledReturnTest([a, b], { iterations: 500 });
    expect(test.days).toBe(150);
    expect(test.months).toBe(3 + 2);
    const all = [...a.returns, ...b.returns];
    expect(test.meanReturn.estimate).toBeCloseTo((all.reduce((s, x) => s + x, 0) / 150) * 365, 10);
    expect(test.meanReturn.low).toBeGreaterThan(0);
    expect(test.sharpe.low).toBeLessThanOrEqual(test.sharpe.estimate);
  });

  it('rejects overlapping segments', () => {
    const a = segment('a', '2018-01-01', [0.01, 0.02]);
    expect(() => pooledReturnTest([a, a])).toThrow(/more than one segment/);
  });
});
