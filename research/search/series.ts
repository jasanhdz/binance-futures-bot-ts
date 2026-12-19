/**
 * Bar series and small rolling helpers for the broad-search screening
 * (docs/research/reports/2026-12-broad-search-v1-prereg.md).
 *
 * A series is a sorted, de-duplicated array of bars of one interval. Gaps stay gaps (no
 * forward fill): rules look bars up by timestamp and skip a trade when its entry or exit
 * bar is missing.
 */
import type { Kline } from '../data/binance-public';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;

export interface Series {
  readonly symbol: string;
  readonly intervalMs: number;
  readonly t: Float64Array;
  readonly o: Float64Array;
  readonly h: Float64Array;
  readonly l: Float64Array;
  readonly c: Float64Array;
  readonly v: Float64Array;
}

export interface RawBar {
  readonly openTimeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

/**
 * Builds a series from bars (any order; duplicates dropped; µs timestamps normalized).
 * Price series drop bars with a non-positive open; `allowNonPositive` keeps them (premium
 * index values are often negative).
 */
export function seriesFromBars(
  symbol: string,
  intervalMs: number,
  bars: readonly (RawBar | Kline)[],
  options: { allowNonPositive?: boolean } = {},
): Series {
  const time = (b: RawBar | Kline): number =>
    b.openTimeMs > 1e14 ? Math.floor(b.openTimeMs / 1000) : b.openTimeMs;
  const valid = bars.filter(
    (b) =>
      Number.isFinite(b.open) &&
      Number.isFinite(b.close) &&
      (options.allowNonPositive === true || b.open > 0),
  );
  let ordered = true;
  for (let i = 1; i < valid.length && ordered; i += 1)
    if (time(valid[i]) < time(valid[i - 1])) ordered = false;
  const byTime = ordered ? valid : [...valid].sort((a, b) => time(a) - time(b));
  const sorted = byTime.filter((b, i) => i === 0 || time(b) !== time(byTime[i - 1]));
  const n = sorted.length;
  const series = {
    symbol,
    intervalMs,
    t: new Float64Array(n),
    o: new Float64Array(n),
    h: new Float64Array(n),
    l: new Float64Array(n),
    c: new Float64Array(n),
    v: new Float64Array(n),
  };
  sorted.forEach((b, i) => {
    series.t[i] = time(b);
    series.o[i] = b.open;
    series.h[i] = b.high;
    series.l[i] = b.low;
    series.c[i] = b.close;
    series.v[i] = b.volume;
  });
  return series;
}

/** Keeps the bars with `fromMs <= openTime < toMs`. */
export function sliceSeries(series: Series, fromMs: number, toMs: number): Series {
  const start = lowerBound(series.t, fromMs);
  const end = lowerBound(series.t, toMs);
  return {
    symbol: series.symbol,
    intervalMs: series.intervalMs,
    t: series.t.slice(start, end),
    o: series.o.slice(start, end),
    h: series.h.slice(start, end),
    l: series.l.slice(start, end),
    c: series.c.slice(start, end),
    v: series.v.slice(start, end),
  };
}

/** First index with `values[i] >= target`. */
export function lowerBound(values: Float64Array, target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the bar opening exactly at `timeMs`, or -1. */
export function indexAt(series: Series, timeMs: number): number {
  const i = lowerBound(series.t, timeMs);
  return i < series.t.length && series.t[i] === timeMs ? i : -1;
}

/** Last open time of the series (or -Infinity when empty). */
export function lastTime(series: Series): number {
  return series.t.length === 0 ? Number.NEGATIVE_INFINITY : series.t[series.t.length - 1];
}

/**
 * Aggregates a series into UTC-aligned buckets of `intervalMs`. Only **complete**
 * buckets (every sub-bar present) are emitted, so a bucket never exists before it has
 * closed and a hole never produces a partial bar.
 */
export function resampleSeries(series: Series, intervalMs: number): Series {
  const per = intervalMs / series.intervalMs;
  if (!Number.isInteger(per) || per < 1) throw new Error('resample: bad interval ratio');
  const bars: RawBar[] = [];
  let i = 0;
  const n = series.t.length;
  while (i < n) {
    const bucket = Math.floor(series.t[i] / intervalMs) * intervalMs;
    let j = i;
    let high = Number.NEGATIVE_INFINITY;
    let low = Number.POSITIVE_INFINITY;
    let volume = 0;
    while (j < n && series.t[j] < bucket + intervalMs) {
      high = Math.max(high, series.h[j]);
      low = Math.min(low, series.l[j]);
      volume += series.v[j];
      j += 1;
    }
    if (j - i === per && series.t[i] === bucket) {
      bars.push({
        openTimeMs: bucket,
        open: series.o[i],
        high,
        low,
        close: series.c[j - 1],
        volume,
      });
    }
    i = j;
  }
  return seriesFromBars(series.symbol, intervalMs, bars);
}

/** Prefix sums (length n+1) of `values` and of their squares; NaN treated as 0. */
export function prefixSums(values: ArrayLike<number>): { s: Float64Array; s2: Float64Array } {
  const n = values.length;
  const s = new Float64Array(n + 1);
  const s2 = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    const x = Number.isFinite(values[i]) ? values[i] : 0;
    s[i + 1] = s[i] + x;
    s2[i + 1] = s2[i] + x * x;
  }
  return { s, s2 };
}

/** Mean of `values[from..to)` from prefix sums. */
export function windowMean(sums: { s: Float64Array }, from: number, to: number): number {
  return (sums.s[to] - sums.s[from]) / (to - from);
}

/** Population standard deviation of `values[from..to)` from prefix sums. */
export function windowStd(
  sums: { s: Float64Array; s2: Float64Array },
  from: number,
  to: number,
): number {
  const k = to - from;
  const m = (sums.s[to] - sums.s[from]) / k;
  const variance = (sums.s2[to] - sums.s2[from]) / k - m * m;
  return Math.sqrt(Math.max(0, variance));
}

/** One-bar simple returns `c[i]/c[i-1] - 1` (index 0 = NaN). */
export function closeReturns(series: Series): Float64Array {
  const out = new Float64Array(series.c.length);
  out[0] = Number.NaN;
  for (let i = 1; i < series.c.length; i += 1) out[i] = series.c[i] / series.c[i - 1] - 1;
  return out;
}

/** UTC hour (0-23) of a timestamp. */
export function utcHour(timeMs: number): number {
  return Math.floor((((timeMs % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS);
}

/** UTC day start of a timestamp. */
export function dayStart(timeMs: number): number {
  return Math.floor(timeMs / DAY_MS) * DAY_MS;
}

/** UTC weekday, 0 = Sunday … 6 = Saturday. */
export function utcWeekday(timeMs: number): number {
  return new Date(timeMs).getUTCDay();
}
