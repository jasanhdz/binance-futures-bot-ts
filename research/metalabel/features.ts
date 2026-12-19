/**
 * Decision-time features and fixed-horizon labels of the H5 meta-labeling study
 * (docs/research/reports/2026-12-metalabeling-h5-v1.md).
 *
 * `computeFeatures(input, t, symbol)` reads only bars ≤ t, funding events and open-interest
 * snapshots with timestamp ≤ the close of bar t, and the base strategy's signal and target
 * weight decided at that close. It is the single function that a live overlay would call;
 * a test checks that truncating every input after t leaves the result unchanged.
 */

export const FEATURE_NAMES = [
  'vol20',
  'volOfVol',
  'agreement',
  'maDistance',
  'drawdown',
  'xsMomRank',
  'fundingLevel',
  'fundingChange',
  'oiChange7d',
  'btcTrend',
  'btcVol20',
  'side',
] as const;

export const FEATURE_COUNT = FEATURE_NAMES.length;
/** Label horizon in daily bars (pre-registered). */
export const LABEL_HORIZON = 10;
/** Round-trip cost of a label (taker 5 + slippage 3 bps per side, pre-registered). */
export const LABEL_ROUND_TRIP_BPS = 16;

const DAY = 86_400_000;
const PER_YEAR = 365;

export interface TimedSeries {
  readonly timeMs: ArrayLike<number>;
  readonly value: ArrayLike<number>;
}

/** Daily panel on a common grid plus the base strategy's decisions. */
export interface FeatureInput {
  readonly symbols: readonly string[];
  readonly btcSymbol: string;
  /** Close time (ms) of each bar of the grid. */
  readonly closeTimeMs: ArrayLike<number>;
  readonly open: Readonly<Record<string, ArrayLike<number>>>;
  readonly close: Readonly<Record<string, ArrayLike<number>>>;
  /** First listed bar of each symbol on the grid. */
  readonly firstIndex: Readonly<Record<string, number>>;
  /** Funding events (time, rate), sorted by time. */
  readonly funding: Readonly<Record<string, TimedSeries>>;
  /** Open-interest snapshots (time, contracts), sorted by time; may be empty. */
  readonly openInterest: Readonly<Record<string, TimedSeries>>;
  /** Base ensemble signal decided at the close of each bar. */
  readonly signal: Readonly<Record<string, ArrayLike<number>>>;
  /** Base final target weight decided at the close of each bar. */
  readonly weight: Readonly<Record<string, ArrayLike<number>>>;
}

/** Number of entries with time ≤ `timeMs` (binary search on a sorted series). */
export function countUpTo(times: ArrayLike<number>, timeMs: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= timeMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function dailyReturn(close: ArrayLike<number>, k: number): number {
  return close[k] / close[k - 1] - 1;
}

/** Sample standard deviation of the `length` daily returns ending at bar t (NaN if short). */
function dailyVol(close: ArrayLike<number>, first: number, t: number, length: number): number {
  if (t - length < first) return Number.NaN;
  let sum = 0;
  for (let k = t - length + 1; k <= t; k += 1) sum += dailyReturn(close, k);
  const m = sum / length;
  let ss = 0;
  for (let k = t - length + 1; k <= t; k += 1) ss += (dailyReturn(close, k) - m) ** 2;
  return Math.sqrt(ss / (length - 1));
}

function fundingSum(series: TimedSeries | undefined, fromMs: number, toMs: number): number {
  if (!series) return 0;
  const end = countUpTo(series.timeMs, toMs);
  let sum = 0;
  for (let i = countUpTo(series.timeMs, fromMs); i < end; i += 1) sum += series.value[i];
  return sum;
}

function fundingCount(series: TimedSeries | undefined, fromMs: number, toMs: number): number {
  if (!series) return 0;
  return countUpTo(series.timeMs, toMs) - countUpTo(series.timeMs, fromMs);
}

/** Last value with time in (timeMs − maxAge, timeMs], else NaN. */
function valueAt(series: TimedSeries | undefined, timeMs: number, maxAgeMs: number): number {
  if (!series) return Number.NaN;
  const index = countUpTo(series.timeMs, timeMs) - 1;
  if (index < 0 || series.timeMs[index] <= timeMs - maxAgeMs) return Number.NaN;
  return series.value[index];
}

/**
 * The 12 pre-registered features for `symbol` at the close of bar t (NaN = unavailable;
 * the study imputes 0 after standardization). Undefined when the base has no position.
 */
export function computeFeatures(
  input: FeatureInput,
  t: number,
  symbol: string,
): number[] | undefined {
  const w = input.weight[symbol][t];
  if (!Number.isFinite(w) || w === 0) return undefined;
  const s = Math.sign(w);
  const close = input.close[symbol];
  const first = input.firstIndex[symbol];
  const closeMs = input.closeTimeMs[t];
  const sd20 = dailyVol(close, first, t, 20);
  const vol20 = Math.log(sd20 * Math.sqrt(PER_YEAR));

  let volOfVol = Number.NaN;
  if (t - 79 >= first) {
    const vols: number[] = [];
    for (let k = t - 59; k <= t; k += 1) vols.push(dailyVol(close, first, k, 20));
    const m = vols.reduce((a, b) => a + b, 0) / vols.length;
    const sd = Math.sqrt(vols.reduce((a, v) => a + (v - m) ** 2, 0) / (vols.length - 1));
    volOfVol = m > 0 ? sd / m : Number.NaN;
  }

  const agreement = Math.abs(input.signal[symbol][t]);

  let maDistance = Number.NaN;
  if (t - 49 >= first && sd20 > 0) {
    let sum = 0;
    for (let k = t - 49; k <= t; k += 1) sum += close[k];
    maDistance = (s * Math.log(close[t] / (sum / 50))) / sd20;
  }

  let drawdown = Number.NaN;
  if (t - 59 >= first) {
    let hi = Number.NEGATIVE_INFINITY;
    let lo = Number.POSITIVE_INFINITY;
    for (let k = t - 59; k <= t; k += 1) {
      hi = Math.max(hi, close[k]);
      lo = Math.min(lo, close[k]);
    }
    drawdown = s > 0 ? Math.log(close[t] / hi) : Math.log(lo / close[t]);
  }

  let xsMomRank = Number.NaN;
  const momentum = (sym: string): number => {
    const c = input.close[sym];
    return t - 60 >= input.firstIndex[sym] ? c[t] / c[t - 60] - 1 : Number.NaN;
  };
  const own = momentum(symbol);
  if (Number.isFinite(own)) {
    const others = input.symbols.map(momentum).filter((value) => Number.isFinite(value));
    if (others.length >= 2) {
      let below = 0;
      for (const value of others) below += value < own ? 1 : value === own ? 0.5 : 0;
      below -= 0.5; // the symbol itself counted as a tie
      xsMomRank = s * ((2 * below) / (others.length - 1) - 1);
    }
  }

  const funding = input.funding[symbol];
  let fundingLevel = Number.NaN;
  let fundingChange = Number.NaN;
  if (fundingCount(funding, closeMs - 3 * DAY, closeMs) > 0) {
    const level = (fundingSum(funding, closeMs - 3 * DAY, closeMs) * PER_YEAR) / 3;
    fundingLevel = s * level;
    if (fundingCount(funding, closeMs - 30 * DAY, closeMs) > 0) {
      const month = (fundingSum(funding, closeMs - 30 * DAY, closeMs) * PER_YEAR) / 30;
      fundingChange = s * (level - month);
    }
  }

  const oi = input.openInterest[symbol];
  const oiNow = valueAt(oi, closeMs, DAY);
  const oiPast = valueAt(oi, closeMs - 7 * DAY, DAY);
  const oiChange7d = oiNow > 0 && oiPast > 0 ? Math.log(oiNow / oiPast) : Number.NaN;

  const btc = input.btcSymbol;
  const btcSignal = input.signal[btc]?.[t];
  const btcTrend = Number.isFinite(btcSignal) ? s * btcSignal : Number.NaN;
  const btcSd = input.close[btc]
    ? dailyVol(input.close[btc], input.firstIndex[btc], t, 20)
    : Number.NaN;
  const btcVol20 = Math.log(btcSd * Math.sqrt(PER_YEAR));

  return [
    vol20,
    volOfVol,
    agreement,
    maDistance,
    drawdown,
    xsMomRank,
    fundingLevel,
    fundingChange,
    oiChange7d,
    btcTrend,
    btcVol20,
    s,
  ];
}

export interface Label {
  /** Net return of one unit of notional in the base direction (fraction). */
  readonly net: number;
  readonly y: 0 | 1;
  /** First and last bar of the label window (t+1 … t+H). */
  readonly windowStart: number;
  readonly windowEnd: number;
}

/**
 * Fixed-horizon label of the position decided at the close of bar t in direction `side`:
 * entered at the open of t+1, closed at the close of t+H, funding paid in between, minus
 * the round-trip cost. Undefined when the window is not complete.
 */
export function computeLabel(
  input: Pick<FeatureInput, 'open' | 'close' | 'closeTimeMs' | 'funding'>,
  t: number,
  symbol: string,
  side: number,
  horizon = LABEL_HORIZON,
): Label | undefined {
  const end = t + horizon;
  if (end >= input.closeTimeMs.length) return undefined;
  const entry = input.open[symbol][t + 1];
  const exit = input.close[symbol][end];
  if (!(entry > 0) || !(exit > 0)) return undefined;
  const funding = fundingSum(input.funding[symbol], input.closeTimeMs[t], input.closeTimeMs[end]);
  const net = side * (exit / entry - 1) - side * funding - LABEL_ROUND_TRIP_BPS / 10_000;
  return { net, y: net > 0 ? 1 : 0, windowStart: t + 1, windowEnd: end };
}
