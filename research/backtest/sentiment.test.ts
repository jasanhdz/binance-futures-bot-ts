import { describe, expect, it } from 'vitest';
import type { MetricsRow } from '../data/binance-public';
import {
  buckets,
  composite,
  contrarianDirection,
  countEpisodes,
  crossSectionalMean,
  dailyMetrics,
  directionWeights,
  filterSignals,
  oiTrend,
  parseFearGreedJson,
  shuffleRuns,
  trailingFundingOnGrid,
  trailingMean,
  trailingPercentRank,
} from './sentiment';

const DAY = 86_400_000;
const T0 = Date.UTC(2024, 0, 1);

describe('parseFearGreedJson', () => {
  it('maps the UTC day of each timestamp to its value', () => {
    const text = JSON.stringify({
      data: [
        { value: '12', timestamp: String(T0 / 1000 + 86_400) },
        { value: '80', timestamp: String(T0 / 1000) },
        { value: 'x', timestamp: '1' },
      ],
    });
    const map = parseFearGreedJson(text);
    expect(map.get('2024-01-01')).toBe(80);
    expect(map.get('2024-01-02')).toBe(12);
    expect(map.size).toBe(2);
  });
});

describe('trailingPercentRank', () => {
  it('ranks within the trailing window including today, ties count half', () => {
    const r = trailingPercentRank([1, 2, 3, 3, Number.NaN, 0], 4, 2);
    expect(r[0]).toBeNaN(); // only one value
    expect(r[1]).toBeCloseTo(0.75); // [1,2]: below 1 + half of itself
    expect(r[3]).toBeCloseTo((2 + 1) / 4); // [1,2,3,3]
    expect(r[4]).toBeNaN();
    expect(r[5]).toBeCloseTo(0.5 / 3); // window [3, 3, NaN, 0]: 3 values
  });
  it('only looks back (a future value never changes a past rank)', () => {
    const a = trailingPercentRank([5, 1, 2, 3], 10, 1);
    const b = trailingPercentRank([5, 1, 2, 3, 100, -100], 10, 1);
    expect(Array.from(b.slice(0, 4))).toEqual(Array.from(a));
  });
});

describe('helpers', () => {
  it('trailingMean needs half the window', () => {
    const m = trailingMean([1, Number.NaN, Number.NaN, 4], 3);
    expect(m[2]).toBeNaN();
    expect(m[3]).toBeNaN();
    expect(trailingMean([1, 2, Number.NaN, 4], 3)[3]).toBeCloseTo(3);
  });
  it('crossSectionalMean needs minSymbols', () => {
    const m = crossSectionalMean(
      [
        [1, 1],
        [3, Number.NaN],
      ],
      2,
      2,
    );
    expect(m[0]).toBe(2);
    expect(m[1]).toBeNaN();
  });
  it('composite requires every rank', () => {
    const c = composite(
      [
        [0.2, 0.4],
        [0.6, Number.NaN],
      ],
      2,
    );
    expect(c[0]).toBeCloseTo(0.4);
    expect(c[1]).toBeNaN();
  });
  it('oiTrend is 0 for a flat series', () => {
    const t = oiTrend(new Array(40).fill(10));
    expect(t[28]).toBeNaN();
    expect(t[29]).toBeCloseTo(0);
  });
  it('buckets', () => {
    expect(Array.from(buckets([0.95, 0.05, 0.5, Number.NaN, 0.8, 0.2], 0.2))).toEqual([
      1, -1, 0, 0, 1, -1,
    ]);
  });
});

describe('dailyMetrics', () => {
  it('aggregates a day without the next midnight snapshot', () => {
    const row = (timeMs: number, oi: number, ratio: number, taker: number): MetricsRow => ({
      timeMs,
      openInterest: oi,
      openInterestValue: oi,
      topTraderAccountRatio: ratio,
      topTraderPositionRatio: ratio,
      longShortAccountRatio: ratio,
      takerBuySellRatio: taker,
    });
    const rows = [
      row(T0, 10, 1, 2),
      row(T0 + 3_600_000, 12, 3, 0),
      row(T0 + DAY, 99, 99, 99), // belongs to day 2
    ];
    const m = dailyMetrics(rows, ['2024-01-01', '2024-01-02']);
    expect(m.openInterest[0]).toBe(12);
    expect(m.logTopAccountRatio[0]).toBeCloseTo(Math.log(2));
    expect(m.logTakerRatio[0]).toBeCloseTo(Math.log(2)); // the 0 is dropped
    expect(m.openInterest[1]).toBe(99);
  });
});

describe('trailingFundingOnGrid', () => {
  it('sums the events of (close − N d, close], annualized, without look-ahead', () => {
    const starts = [0, 1, 2, 3].map((i) => T0 + i * DAY);
    const events = [
      { timeMs: T0 - 8 * 3_600_000, rate: 1 },
      { timeMs: T0 + DAY, rate: 2 }, // exactly the close of day 0
      { timeMs: T0 + DAY + 1, rate: 4 },
    ];
    const f = trailingFundingOnGrid(starts, events, 1);
    expect(f[0]).toBeCloseTo(2 * 365); // (T0, T0+1d]
    expect(f[1]).toBeCloseTo(4 * 365);
    expect(f[2]).toBe(0);
  });
});

describe('contrarianDirection', () => {
  it('fades the bucket for `hold` decisions, renews and flips', () => {
    const d = contrarianDirection([1, 0, 0, 0, -1, 0, 1, 0], 2);
    expect(Array.from(d)).toEqual([-1, -1, 0, 0, 1, 1, -1, -1]);
    expect(countEpisodes(d)).toBe(3);
    expect(Array.from(contrarianDirection([1, 0, 0], 2, true))).toEqual([1, 1, 0]);
  });
});

describe('shuffleRuns', () => {
  it('keeps the values and the prefix', () => {
    const values = [9, 9, 0, 1, 1, 0, -1, 0, 0];
    const s = shuffleRuns(values, 2, 7);
    expect(Array.from(s.slice(0, 2))).toEqual([9, 9]);
    const sorted = (a: ArrayLike<number>) => Array.from(a).sort((x, y) => x - y);
    expect(sorted(s.slice(2))).toEqual(sorted(values.slice(2)));
    expect(Array.from(shuffleRuns(values, 2, 7))).toEqual(Array.from(s));
  });
});

describe('filterSignals', () => {
  it('scales longs in euphoria and shorts in panic; inverted does the opposite', () => {
    const signals = { A: Float64Array.from([0.8, -0.8, 0.8, -0.8, Number.NaN]) };
    const b = [1, 1, -1, -1, 1];
    expect(Array.from(filterSignals(signals, b, 0.5).A)).toEqual([0.4, -0.8, 0.8, -0.4, 0]);
    expect(Array.from(filterSignals(signals, b, 0, true).A)).toEqual([0.8, 0, 0, -0.8, 0]);
  });
});

describe('directionWeights', () => {
  it('splits 1× over listed symbols', () => {
    const w = directionWeights([1, -1, 0], ['A', 'B'], {
      A: [1, 1, 1],
      B: [Number.NaN, 1, 1],
    });
    expect(Array.from(w.A)).toEqual([1, -0.5, 0]);
    expect(Array.from(w.B)).toEqual([0, -0.5, 0]);
  });
});
