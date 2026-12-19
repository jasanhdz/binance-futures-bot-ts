/**
 * Market sentiment extremes study v1 (docs/research/reports/2026-12-sentiment-h7-v1.md,
 * hypothesis H7): daily sentiment components, trailing percentile ranks, the equal-weight
 * composite, extreme buckets, the contrarian direction (variant A), the filter over a
 * signal strategy (variant B) and the run-shuffling random control. Pure functions over a
 * consecutive daily grid (index i = UTC day i of the backtest panel).
 */
import type { MetricsRow } from '../data/binance-public';
import { seededRandom } from '../lib/stats';

const DAY_MS = 86_400_000;

export const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Fear & Greed history (alternative.me JSON): UTC day of the timestamp → value 0–100. */
export function parseFearGreedJson(text: string): Map<string, number> {
  const parsed = JSON.parse(text) as { data?: { value?: string; timestamp?: string }[] };
  const out = new Map<string, number>();
  for (const entry of parsed.data ?? []) {
    const value = Number(entry.value);
    const timestamp = Number(entry.timestamp);
    if (!Number.isFinite(value) || !Number.isFinite(timestamp)) continue;
    out.set(dayOfMs(timestamp * 1000), value);
  }
  return out;
}

/** Values of `map` on the day grid (NaN where missing). */
export function onGrid(days: readonly string[], map: ReadonlyMap<string, number>): Float64Array {
  return Float64Array.from(days, (day) => map.get(day) ?? Number.NaN);
}

/**
 * Trailing percentile rank of `values[i]` within the finite values of the last
 * `windowDays` grid days including i: (count < x + ½ count = x) / count. NaN when x is
 * missing or fewer than `minCount` values are available.
 */
export function trailingPercentRank(
  values: ArrayLike<number>,
  windowDays = 365,
  minCount = 60,
): Float64Array {
  const out = new Float64Array(values.length).fill(Number.NaN);
  for (let i = 0; i < values.length; i += 1) {
    const x = values[i];
    if (!Number.isFinite(x)) continue;
    let below = 0;
    let equal = 0;
    let count = 0;
    for (let j = Math.max(0, i - windowDays + 1); j <= i; j += 1) {
      const v = values[j];
      if (!Number.isFinite(v)) continue;
      count += 1;
      if (v < x) below += 1;
      else if (v === x) equal += 1;
    }
    if (count >= minCount) out[i] = (below + equal / 2) / count;
  }
  return out;
}

/** Trailing mean over `window` grid days; NaN unless at least half the values are finite. */
export function trailingMean(values: ArrayLike<number>, window: number): Float64Array {
  const out = new Float64Array(values.length).fill(Number.NaN);
  for (let i = window - 1; i < values.length; i += 1) {
    let sum = 0;
    let count = 0;
    for (let j = i - window + 1; j <= i; j += 1) {
      if (Number.isFinite(values[j])) {
        sum += values[j];
        count += 1;
      }
    }
    if (count * 2 >= window) out[i] = sum / count;
  }
  return out;
}

/** Cross-sectional mean per day over symbols with a finite value; NaN below `minSymbols`. */
export function crossSectionalMean(
  series: readonly ArrayLike<number>[],
  length: number,
  minSymbols = 6,
): Float64Array {
  const out = new Float64Array(length).fill(Number.NaN);
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    let count = 0;
    for (const s of series) {
      const v = s[i];
      if (Number.isFinite(v)) {
        sum += v;
        count += 1;
      }
    }
    if (count >= minSymbols) out[i] = sum / count;
  }
  return out;
}

/** Per-day aggregates of the 5-minute metrics of one symbol on the day grid. */
export interface DailyMetrics {
  /** Last open interest (contracts) of the day. */
  readonly openInterest: Float64Array;
  /** log of the day's mean top-trader long/short account ratio. */
  readonly logTopAccountRatio: Float64Array;
  /** log of the day's mean taker buy/sell volume ratio. */
  readonly logTakerRatio: Float64Array;
}

/**
 * Aggregates snapshots with `timeMs` in [day 00:00, next day 00:00) UTC (a snapshot at
 * exactly the next midnight belongs to the next day, so the decision at that close never
 * uses it). Non-positive or non-finite values are dropped.
 */
export function dailyMetrics(rows: readonly MetricsRow[], days: readonly string[]): DailyMetrics {
  const index = new Map(days.map((day, i) => [day, i]));
  const n = days.length;
  const oi = new Float64Array(n).fill(Number.NaN);
  const oiTime = new Float64Array(n).fill(-1);
  const sums = { ratio: new Float64Array(n), taker: new Float64Array(n) };
  const counts = { ratio: new Float64Array(n), taker: new Float64Array(n) };
  for (const row of rows) {
    const i = index.get(dayOfMs(row.timeMs));
    if (i === undefined) continue;
    if (row.openInterest > 0 && row.timeMs > oiTime[i]) {
      oi[i] = row.openInterest;
      oiTime[i] = row.timeMs;
    }
    if (row.topTraderAccountRatio > 0) {
      sums.ratio[i] += row.topTraderAccountRatio;
      counts.ratio[i] += 1;
    }
    if (row.takerBuySellRatio > 0) {
      sums.taker[i] += row.takerBuySellRatio;
      counts.taker[i] += 1;
    }
  }
  const logMean = (s: Float64Array, c: Float64Array) =>
    Float64Array.from(s, (v, i) => (c[i] > 0 ? Math.log(v / c[i]) : Number.NaN));
  return {
    openInterest: oi,
    logTopAccountRatio: logMean(sums.ratio, counts.ratio),
    logTakerRatio: logMean(sums.taker, counts.taker),
  };
}

/** OI component of one symbol: log(mean of 7 days / mean of 30 days). */
export function oiTrend(openInterest: ArrayLike<number>): Float64Array {
  const short = trailingMean(openInterest, 7);
  const long = trailingMean(openInterest, 30);
  return Float64Array.from(short, (s, i) =>
    s > 0 && long[i] > 0 ? Math.log(s / long[i]) : Number.NaN,
  );
}

/**
 * Trailing funding of one symbol at the close of each grid day (end of day i), annualized:
 * Σ rates with timestamp in (close − days, close] × 365 / days. NaN until the first event
 * is older than the window start (+8 h tolerance).
 */
export function trailingFundingOnGrid(
  dayStartMs: readonly number[],
  events: readonly { timeMs: number; rate: number }[],
  days = 7,
): Float64Array {
  const out = new Float64Array(dayStartMs.length).fill(Number.NaN);
  if (events.length === 0) return out;
  const first = events[0].timeMs;
  let lo = 0;
  let hi = 0;
  let sum = 0;
  for (let i = 0; i < dayStartMs.length; i += 1) {
    const close = dayStartMs[i] + DAY_MS;
    const start = close - days * DAY_MS;
    while (hi < events.length && events[hi].timeMs <= close) sum += events[hi++].rate;
    while (lo < hi && events[lo].timeMs <= start) sum -= events[lo++].rate;
    if (first <= start + 8 * 3_600_000) out[i] = (sum * 365) / days;
  }
  return out;
}

/** Equal-weight mean of the ranks; NaN unless every rank is finite. */
export function composite(ranks: readonly ArrayLike<number>[], length: number): Float64Array {
  const out = new Float64Array(length).fill(Number.NaN);
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    let ok = true;
    for (const r of ranks) {
      if (!Number.isFinite(r[i])) {
        ok = false;
        break;
      }
      sum += r[i];
    }
    if (ok) out[i] = sum / ranks.length;
  }
  return out;
}

/** Bucket from a rank in [0, 1]: +1 euphoria (≥ 1 − q), −1 panic (≤ q), 0 otherwise/missing. */
export function buckets(rank: ArrayLike<number>, q: number): Int8Array {
  return Int8Array.from(rank as ArrayLike<number>, (r) =>
    !Number.isFinite(r) ? 0 : r >= 1 - q ? 1 : r <= q ? -1 : 0,
  );
}

/**
 * Contrarian direction (variant A): a bucket at decision i sets direction −bucket for the
 * decisions i … i + hold − 1 (held `hold` days); a new signal renews the hold or flips.
 * `inverted` follows the crowd instead (control).
 */
export function contrarianDirection(
  bucket: ArrayLike<number>,
  hold: number,
  inverted = false,
): Float64Array {
  const out = new Float64Array(bucket.length);
  let direction = 0;
  let remaining = 0;
  for (let i = 0; i < bucket.length; i += 1) {
    if (bucket[i] !== 0) {
      direction = inverted ? bucket[i] : -bucket[i];
      remaining = hold;
    }
    if (remaining > 0) {
      out[i] = direction;
      remaining -= 1;
    } else {
      out[i] = 0;
    }
  }
  return out;
}

/** Entries from flat plus flips of a direction series within [from, to] (indexes). */
export function countEpisodes(
  direction: ArrayLike<number>,
  from = 0,
  to = direction.length - 1,
): number {
  let episodes = 0;
  for (let i = Math.max(0, from); i <= to && i < direction.length; i += 1) {
    const previous = i === 0 ? 0 : direction[i - 1];
    if (direction[i] !== 0 && direction[i] !== previous) episodes += 1;
  }
  return episodes;
}

/**
 * Random-timing control: `values[from..]` cut into runs of constant value, runs shuffled
 * in time (values kept: same exposure, same number of changes, same long/short days).
 */
export function shuffleRuns(values: ArrayLike<number>, from: number, seed: number): Float64Array {
  const random = seededRandom(seed);
  const out = Float64Array.from(values as ArrayLike<number>);
  const runs: { value: number; length: number }[] = [];
  for (let t = Math.max(0, from); t < values.length; t += 1) {
    const last = runs[runs.length - 1];
    if (last && last.value === values[t]) last.length += 1;
    else runs.push({ value: values[t], length: 1 });
  }
  for (let i = runs.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [runs[i], runs[j]] = [runs[j], runs[i]];
  }
  let t = Math.max(0, from);
  for (const run of runs) {
    out.fill(run.value, t, t + run.length);
    t += run.length;
  }
  return out;
}

/** First index with a finite value (length when none). */
export function firstFinite(values: ArrayLike<number>): number {
  for (let i = 0; i < values.length; i += 1) if (Number.isFinite(values[i])) return i;
  return values.length;
}

/**
 * Variant B: in euphoria (+1) longs are scaled by `scale`, in panic (−1) shorts; with
 * `inverted`, euphoria scales shorts and panic longs (control). NaN signals become 0.
 */
export function filterSignals(
  signals: Readonly<Record<string, Float64Array>>,
  bucket: ArrayLike<number>,
  scale: number,
  inverted = false,
): Record<string, Float64Array> {
  const out: Record<string, Float64Array> = {};
  for (const [symbol, values] of Object.entries(signals)) {
    out[symbol] = Float64Array.from(values, (raw, i) => {
      const signal = Number.isFinite(raw) ? raw : 0;
      const b = bucket[i] ?? 0;
      if (b === 0 || signal === 0) return signal;
      const crowdedSide = inverted ? -b : b;
      return Math.sign(signal) === crowdedSide ? (scale === 0 ? 0 : signal * scale) : signal;
    });
  }
  return out;
}

/** Target weights of a direction series on an asset set: 1× gross, 1/n per listed symbol. */
export function directionWeights(
  direction: ArrayLike<number>,
  assets: readonly string[],
  listed: Readonly<Record<string, ArrayLike<number>>>,
): Record<string, Float64Array> {
  const out: Record<string, Float64Array> = {};
  for (const symbol of assets) out[symbol] = new Float64Array(direction.length);
  for (let i = 0; i < direction.length; i += 1) {
    if (direction[i] === 0) continue;
    const live = assets.filter((symbol) => Number.isFinite(listed[symbol]?.[i]));
    for (const symbol of live) out[symbol][i] = direction[i] / live.length;
  }
  return out;
}
