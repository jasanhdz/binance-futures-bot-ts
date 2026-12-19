/**
 * Candle-run continuation study H8 v1 (docs/research/reports/2026-12-candle-run-h8-v1.md):
 * the first bot's "stacking" rules (git commit 3a6dbc3) rebuilt on closed 5m bars.
 *
 * Pure functions only: series + indicators, the original entry filters, the event-study
 * measures, the conservative intrabar trade simulation (bracket TP/SL, break-even and
 * giveback "belt", cut rules, re-entry after TP), matched random times and funding sums.
 * Decisions use closed bars; execution is at the next bar open.
 */
import type { Kline } from '../data/binance-public';
import type { FundingEvent } from '../lib/costs';

export const BAR_MS = 5 * 60_000;
/** Bars before the decision bar that must be contiguous with volume > 0 (pre-registered). */
export const LOOKBACK_BARS = 120;

export type Direction = 1 | -1;

export interface BarSeries {
  readonly symbol: string;
  readonly openTimeMs: Float64Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
}

export function barSeries(symbol: string, klines: readonly Kline[]): BarSeries {
  const sorted = [...klines]
    .map((k) => ({ ...k, openTimeMs: k.openTimeMs > 1e14 ? k.openTimeMs / 1000 : k.openTimeMs }))
    .sort((a, b) => a.openTimeMs - b.openTimeMs)
    .filter((k, i, all) => i === 0 || k.openTimeMs !== all[i - 1].openTimeMs);
  const n = sorted.length;
  const series = {
    symbol,
    openTimeMs: new Float64Array(n),
    open: new Float64Array(n),
    high: new Float64Array(n),
    low: new Float64Array(n),
    close: new Float64Array(n),
    volume: new Float64Array(n),
  };
  sorted.forEach((k, i) => {
    series.openTimeMs[i] = k.openTimeMs;
    series.open[i] = k.open;
    series.high[i] = k.high;
    series.low[i] = k.low;
    series.close[i] = k.close;
    series.volume[i] = k.volume;
  });
  return series;
}

export interface Indicators {
  readonly ema7: Float64Array;
  readonly ema20: Float64Array;
  readonly ema25: Float64Array;
  readonly ema99: Float64Array;
  /** Mean volume of the 20 bars before bar i (the original `slice(-21, -1)`). */
  readonly volAvg20: Float64Array;
  /** ATR14 (simple mean of true range of bars i-13..i) / close_i. */
  readonly atrPct: Float64Array;
  /** Number of consecutive bars ending at i with no time gap and volume > 0. */
  readonly clean: Int32Array;
}

function isContiguous(series: BarSeries, i: number): boolean {
  return i > 0 && series.openTimeMs[i] - series.openTimeMs[i - 1] === BAR_MS;
}

/** Recursive EMA of closes seeded with the first close; reset after a time gap. */
export function emaSeries(series: BarSeries, period: number): Float64Array {
  const n = series.close.length;
  const out = new Float64Array(n);
  const k = 2 / (period + 1);
  for (let i = 0; i < n; i += 1) {
    out[i] = isContiguous(series, i) ? series.close[i] * k + out[i - 1] * (1 - k) : series.close[i];
  }
  return out;
}

export function indicators(series: BarSeries): Indicators {
  const n = series.close.length;
  const volAvg20 = new Float64Array(n).fill(Number.NaN);
  const atrPct = new Float64Array(n).fill(Number.NaN);
  const clean = new Int32Array(n);
  const tr = new Float64Array(n).fill(Number.NaN);
  for (let i = 0; i < n; i += 1) {
    const ok = series.volume[i] > 0;
    clean[i] = ok ? (isContiguous(series, i) ? clean[i - 1] + 1 : 1) : 0;
    if (isContiguous(series, i)) {
      const prev = series.close[i - 1];
      tr[i] = Math.max(
        series.high[i] - series.low[i],
        Math.abs(series.high[i] - prev),
        Math.abs(series.low[i] - prev),
      );
    }
  }
  let volSum = 0;
  let trSum = 0;
  for (let i = 0; i < n; i += 1) {
    if (i >= 1) volSum += series.volume[i - 1];
    if (i >= 21) volSum -= series.volume[i - 21];
    if (i >= 20) volAvg20[i] = volSum / 20;
    trSum += Number.isFinite(tr[i]) ? tr[i] : 0;
    if (i >= 14) trSum -= Number.isFinite(tr[i - 14]) ? tr[i - 14] : 0;
    if (i >= 14) atrPct[i] = trSum / 14 / series.close[i];
  }
  return {
    ema7: emaSeries(series, 7),
    ema20: emaSeries(series, 20),
    ema25: emaSeries(series, 25),
    ema99: emaSeries(series, 99),
    volAvg20,
    atrPct,
    clean,
  };
}

// ---------------------------------------------------------------- candle shape

export function color(series: BarSeries, i: number): Direction | 0 {
  const d = series.close[i] - series.open[i];
  return d > 0 ? 1 : d < 0 ? -1 : 0;
}

export function bodyPct(series: BarSeries, i: number): number {
  const range = Math.max(1e-9, series.high[i] - series.low[i]);
  return Math.abs(series.close[i] - series.open[i]) / range;
}

export function wickiness(series: BarSeries, i: number): number {
  const range = Math.max(1e-9, series.high[i] - series.low[i]);
  const upper = series.high[i] - Math.max(series.open[i], series.close[i]);
  const lower = Math.min(series.open[i], series.close[i]) - series.low[i];
  return (upper + lower) / range;
}

// ---------------------------------------------------------------- entry rules

/** Original stacking.ts constants (commit 3a6dbc3). */
export const ORIGINAL_ENTRY = Object.freeze({
  volFactor: 1.1,
  volAscTolerance: 0.02,
  minBodyPct: 0.35,
  maxWickiness: 0.55,
  maxExtension: 0.006,
  minAtrPct: 0.0025,
});

export type FilterMode = 'full' | 'raw';

/** Bars i-k+1..i all of colour `dir` (and the lookback window clean). */
export function runCondition(
  series: BarSeries,
  ind: Indicators,
  i: number,
  k: number,
  dir: Direction,
): boolean {
  if (i < LOOKBACK_BARS || ind.clean[i] < LOOKBACK_BARS + 1) return false;
  for (let j = i - k + 1; j <= i; j += 1) if (color(series, j) !== dir) return false;
  return true;
}

/** Original `shouldEnterLongStack` / `shouldEnterShortStack` on closed bars. */
export function entryCondition(
  series: BarSeries,
  ind: Indicators,
  i: number,
  k: number,
  dir: Direction,
  mode: FilterMode,
): boolean {
  if (!runCondition(series, ind, i, k, dir)) return false;
  if (mode === 'raw') return true;
  const p = ORIGINAL_ENTRY;
  const need = p.volFactor * ind.volAvg20[i];
  for (let j = i - k + 1; j <= i; j += 1) {
    if (!(series.volume[j] >= need)) return false;
    if (j > i - k + 1 && series.volume[j] + 1e-12 < series.volume[j - 1] * (1 - p.volAscTolerance))
      return false;
    if (bodyPct(series, j) < p.minBodyPct) return false;
    if (wickiness(series, j) > p.maxWickiness) return false;
  }
  const c = series.close[i];
  const e7 = ind.ema7[i];
  const e25 = ind.ema25[i];
  const e99 = ind.ema99[i];
  const trend = dir === 1 ? c > e25 && e7 > e25 && e25 > e99 : c < e25 && e7 < e25 && e25 < e99;
  if (!trend) return false;
  const extension = dir === 1 ? (c - e25) / e25 : (e25 - c) / e25;
  if (extension > p.maxExtension) return false;
  return ind.atrPct[i] >= p.minAtrPct;
}

// ---------------------------------------------------------------- exit rules

export interface ExitParams {
  readonly id: string;
  /** Take profit as a favourable price move (fraction). */
  readonly takeProfit: number;
  /** Initial stop as an adverse price move (fraction, positive). */
  readonly stopLoss: number;
  /** Break-even lock armed when the peak move reaches `beArm`; stop moves to `beLevel`. */
  readonly beArm: number;
  readonly beLevel: number;
  /** Giveback trailing armed when the peak reaches `trailArm`; stop at `trailKeep` × peak. */
  readonly trailArm: number;
  readonly trailKeep: number;
}

/** Original: TP +100% ROE / 100x + 0.1% buffer, SL near liquidation, BE +20% ROE, giveback 30% after +50% ROE. */
export const EXITS_ORIGINAL: ExitParams = Object.freeze({
  id: 'O',
  takeProfit: 0.011,
  stopLoss: 0.006,
  beArm: 0.002,
  beLevel: 0.002,
  trailArm: 0.005,
  trailKeep: 0.7,
});

/** Conservative alternative: BE armed at +0.3% protecting +0.15%, trailing keeps 50% of the peak. */
export const EXITS_CONSERVATIVE: ExitParams = Object.freeze({
  id: 'C',
  takeProfit: 0.011,
  stopLoss: 0.006,
  beArm: 0.003,
  beLevel: 0.0015,
  trailArm: 0.005,
  trailKeep: 0.5,
});

export function activeStop(params: ExitParams, peak: number): number {
  let stop = -params.stopLoss;
  if (peak >= params.beArm) stop = Math.max(stop, params.beLevel);
  if (peak >= params.trailArm) stop = Math.max(stop, params.trailKeep * peak);
  return stop;
}

const CUT = Object.freeze({ emaDev: 0.003, sharpBody: 0.6, sharpVol: 1.7, maxAgainst: 2 });

function strongAgainst(
  series: BarSeries,
  ind: Indicators,
  x: number,
  at: number,
  against: Direction,
): boolean {
  return (
    color(series, x) === against &&
    bodyPct(series, x) >= CUT.sharpBody &&
    series.volume[x] >= CUT.sharpVol * ind.volAvg20[at]
  );
}

/** Original `shouldStopLongRide` / `shouldStopShortRide` (asymmetric, as written) at bar close j. */
export function cutCondition(
  series: BarSeries,
  ind: Indicators,
  j: number,
  dir: Direction,
): boolean {
  if (j < 3) return false;
  const against: Direction = dir === 1 ? -1 : 1;
  let count = 0;
  for (let x = j - 2; x <= j; x += 1) if (strongAgainst(series, ind, x, j, against)) count += 1;
  if (dir === 1) {
    const belowNow = series.close[j] < ind.ema20[j] * (1 - CUT.emaDev);
    const belowPrev = series.close[j - 1] < ind.ema20[j - 1] * (1 - CUT.emaDev);
    if (belowNow && belowPrev) return true;
    if (strongAgainst(series, ind, j, j, against)) return true;
    return count >= Math.max(1, CUT.maxAgainst);
  }
  if (series.close[j] > ind.ema20[j] * (1 + CUT.emaDev)) return true;
  return count >= Math.max(1, CUT.maxAgainst - 1);
}

/** Original `momentumStillStrong*` after a TP: streak ≥ 2 and last volume ≥ 1.5 × average. */
export function reentryCondition(
  series: BarSeries,
  ind: Indicators,
  j: number,
  dir: Direction,
): boolean {
  if (j < 1) return false;
  if (color(series, j) !== dir || color(series, j - 1) !== dir) return false;
  return series.volume[j] >= 1.5 * ind.volAvg20[j];
}

// ---------------------------------------------------------------- simulation

export type ExitReason = 'tp' | 'sl' | 'guard' | 'cut' | 'gap' | 'end';

export interface SimTrade {
  readonly dir: Direction;
  readonly entryIndex: number;
  readonly exitIndex: number;
  readonly entryTimeMs: number;
  readonly exitTimeMs: number;
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly grossBps: number;
  readonly reason: ExitReason;
  /** 0 = initial entry, 1+ = re-entry after TP. */
  readonly chainPosition: number;
  /** Peak favourable move (fraction) seen at bar closes. */
  readonly peak: number;
}

/**
 * One trade entered at the open of bar `entry`. Conservative intrabar order: gap at the
 * open, then the stop (even if the target is also touched), then the target; the peak and
 * the trailing stop update only at bar close; cut rules at bar close exit at the next open.
 */
export function simulateTrade(
  series: BarSeries,
  ind: Indicators,
  entry: number,
  dir: Direction,
  params: ExitParams,
  chainPosition = 0,
): SimTrade {
  const n = series.close.length;
  const p0 = series.open[entry];
  const move = (price: number): number => (dir * (price - p0)) / p0;
  const priceAt = (m: number): number => p0 * (1 + dir * m);
  let peak = 0;
  let stop = activeStop(params, peak);
  const done = (j: number, price: number, reason: ExitReason, timeMs: number): SimTrade => ({
    dir,
    entryIndex: entry,
    exitIndex: j,
    entryTimeMs: series.openTimeMs[entry],
    exitTimeMs: timeMs,
    entryPrice: p0,
    exitPrice: price,
    grossBps: move(price) * 10_000,
    reason,
    chainPosition,
    peak,
  });
  for (let j = entry; j < n; j += 1) {
    const t = series.openTimeMs[j];
    if (j > entry) {
      if (j === n - 1) return done(j, series.open[j], 'end', t);
      const openMove = move(series.open[j]);
      if (openMove <= stop)
        return done(j, series.open[j], stop === -params.stopLoss ? 'sl' : 'guard', t);
      if (openMove >= params.takeProfit) return done(j, series.open[j], 'tp', t);
    }
    const adverse = move(dir === 1 ? series.low[j] : series.high[j]);
    const favourable = move(dir === 1 ? series.high[j] : series.low[j]);
    const intrabarTime = t + BAR_MS - 1;
    if (adverse <= stop) {
      return done(j, priceAt(stop), stop === -params.stopLoss ? 'sl' : 'guard', intrabarTime);
    }
    if (favourable >= params.takeProfit) {
      return done(j, priceAt(params.takeProfit), 'tp', intrabarTime);
    }
    peak = Math.max(peak, favourable);
    stop = activeStop(params, peak);
    const next = j + 1;
    if (next >= n || !isContiguous(series, next)) {
      return done(j, series.close[j], 'gap', intrabarTime);
    }
    if (cutCondition(series, ind, j, dir)) {
      return done(next, series.open[next], 'cut', series.openTimeMs[next]);
    }
  }
  const last = n - 1;
  return done(last, series.close[last], 'end', series.openTimeMs[last]);
}

/**
 * Bar whose close is the first new decision while flat: exits inside bar j (or at its
 * open, including cut exits at the next open) leave the book flat for the close of j.
 */
export function flatFrom(trade: SimTrade): number {
  return trade.exitIndex;
}

/** A trade plus its re-entries after take profits (the original `REENTER_ON_TP`). */
export function simulateChain(
  series: BarSeries,
  ind: Indicators,
  entry: number,
  dir: Direction,
  params: ExitParams,
  maxChain = 50,
): SimTrade[] {
  const trades: SimTrade[] = [];
  let start = entry;
  for (let position = 0; position < maxChain; position += 1) {
    const trade = simulateTrade(series, ind, start, dir, params, position);
    trades.push(trade);
    if (trade.reason !== 'tp') break;
    const j = trade.exitIndex;
    if (j + 1 >= series.close.length || !isContiguous(series, j + 1)) break;
    if (!reentryCondition(series, ind, j, dir)) break;
    start = j + 1;
  }
  return trades;
}

/**
 * The strategy on one symbol: one position at a time; a signal at the close of bar i
 * (while flat) enters at the open of i+1. Signals while a position is open are ignored.
 * A trade exiting inside bar j (or at its open) leaves the book flat for the decision at
 * the close of bar j.
 */
export function runStrategy(
  series: BarSeries,
  ind: Indicators,
  signal: (i: number) => Direction | 0,
  params: ExitParams,
): SimTrade[] {
  const trades: SimTrade[] = [];
  const n = series.close.length;
  let i = 0;
  while (i < n - 1) {
    const dir = signal(i);
    if (dir !== 0 && isContiguous(series, i + 1)) {
      const chain = simulateChain(series, ind, i + 1, dir, params);
      trades.push(...chain);
      i = Math.max(i + 1, flatFrom(chain[chain.length - 1]));
      continue;
    }
    i += 1;
  }
  return trades;
}

/** Signal of the original rules (long first, as in main.ts) at bar i. */
export function originalSignal(
  series: BarSeries,
  ind: Indicators,
  k: number,
  mode: FilterMode,
): (i: number) => Direction | 0 {
  return (i) => {
    if (entryCondition(series, ind, i, k, 1, mode)) return 1;
    if (entryCondition(series, ind, i, k, -1, mode)) return -1;
    return 0;
  };
}

// ---------------------------------------------------------------- event study

export const EVENT_HORIZON = 5;

export interface EventMeasure {
  readonly index: number;
  readonly dir: Direction;
  readonly timeMs: number;
  /** cont[m] = bars i+1..i+m+1 all of colour dir. */
  readonly cont: readonly [boolean, boolean, boolean];
  /** Signed gross bps from open i+1 to close i+h, h = 1..5. */
  readonly forwardBps: readonly number[];
}

/** Whether bars i+1..i+EVENT_HORIZON exist and are contiguous with bar i. */
export function hasForwardWindow(series: BarSeries, i: number): boolean {
  if (i + EVENT_HORIZON >= series.close.length) return false;
  return series.openTimeMs[i + EVENT_HORIZON] - series.openTimeMs[i] === EVENT_HORIZON * BAR_MS;
}

export function measureEvent(series: BarSeries, i: number, dir: Direction): EventMeasure {
  const entry = series.open[i + 1];
  const forwardBps: number[] = [];
  for (let h = 1; h <= EVENT_HORIZON; h += 1) {
    forwardBps.push(((dir * (series.close[i + h] - entry)) / entry) * 10_000);
  }
  const c1 = color(series, i + 1) === dir;
  const c2 = c1 && color(series, i + 2) === dir;
  const c3 = c2 && color(series, i + 3) === dir;
  return { index: i, dir, timeMs: series.openTimeMs[i], cont: [c1, c2, c3], forwardBps };
}

/** First trigger of each run: the condition holds at i and not at i-1. */
export function detectFirstTriggers(
  series: BarSeries,
  ind: Indicators,
  k: number,
  mode: FilterMode,
): { index: number; dir: Direction }[] {
  const out: { index: number; dir: Direction }[] = [];
  const n = series.close.length;
  for (const dir of [1, -1] as const) {
    let previous = false;
    for (let i = 0; i < n; i += 1) {
      const now = entryCondition(series, ind, i, k, dir, mode);
      if (now && !previous && hasForwardWindow(series, i)) out.push({ index: i, dir });
      previous = now;
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

// ---------------------------------------------------------------- matched random times

/** Key of the matching cell: UTC year and hour of the decision bar's close. */
export function matchKey(timeMs: number): string {
  const d = new Date(timeMs + BAR_MS);
  return `${d.getUTCFullYear()}-${d.getUTCHours()}`;
}

/** Candidate decision bars per (year, hour): clean lookback and a full forward window. */
export function matchPools(series: BarSeries, ind: Indicators): Map<string, number[]> {
  const pools = new Map<string, number[]>();
  for (let i = LOOKBACK_BARS; i < series.close.length; i += 1) {
    if (ind.clean[i] < LOOKBACK_BARS + 1 || !hasForwardWindow(series, i)) continue;
    const key = matchKey(series.openTimeMs[i]);
    const pool = pools.get(key);
    if (pool) pool.push(i);
    else pools.set(key, [i]);
  }
  return pools;
}

export function drawMatched(
  pools: ReadonlyMap<string, readonly number[]>,
  timeMs: number,
  random: () => number,
): number | undefined {
  const pool = pools.get(matchKey(timeMs));
  if (!pool || pool.length === 0) return undefined;
  return pool[Math.floor(random() * pool.length)];
}

// ---------------------------------------------------------------- funding

export interface FundingIndex {
  readonly times: Float64Array;
  /** cumulative[i] = sum of rates of events 0..i-1. */
  readonly cumulative: Float64Array;
}

export function fundingIndex(events: readonly FundingEvent[]): FundingIndex {
  const sorted = [...events].sort((a, b) => a.timeMs - b.timeMs);
  const times = new Float64Array(sorted.length);
  const cumulative = new Float64Array(sorted.length + 1);
  sorted.forEach((e, i) => {
    times[i] = e.timeMs;
    cumulative[i + 1] = cumulative[i] + e.rate;
  });
  return { times, cumulative };
}

/** Number of events with time ≤ t. */
function upper(times: Float64Array, t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Funding paid (bps, positive = cost) for a position open over (entryMs, exitMs]. */
export function fundingPaidBps(
  index: FundingIndex,
  dir: Direction,
  entryMs: number,
  exitMs: number,
): number {
  const sum =
    index.cumulative[upper(index.times, exitMs)] - index.cumulative[upper(index.times, entryMs)];
  return dir * sum * 10_000;
}

// ---------------------------------------------------------------- sizing and ruin

export interface CostScenario {
  readonly id: string;
  /** Fees + slippage for the round trip (bps of notional). */
  readonly roundTripBps: number;
  readonly fundingMultiplier: number;
}

export const BASE_COSTS: CostScenario = Object.freeze({
  id: 'base',
  roundTripBps: 5 + 5 + 2 + 2,
  fundingMultiplier: 1,
});

export function netBps(grossBps: number, fundingBps: number, costs: CostScenario): number {
  return grossBps - costs.roundTripBps - costs.fundingMultiplier * fundingBps;
}

/** Notional as a multiple of equity for a fixed risk per trade at the initial stop. */
export function riskNotional(riskFraction: number, stopLoss: number, roundTripBps: number): number {
  return riskFraction / (stopLoss + roundTripBps / 10_000);
}

/**
 * Equity multiplier of one trade with the original setup (85% of the balance as margin at
 * 100x: equity return = 85 × net price return), floored at total loss.
 */
export function originalSetupMultiplier(netBpsValue: number, exposure = 85): number {
  return Math.max(0, 1 + (exposure * netBpsValue) / 10_000);
}

export interface RuinResult {
  readonly length: number;
  readonly paths: number;
  readonly ruinProbability: number;
  readonly halfProbability: number;
  readonly medianFinal: number;
}

/** i.i.d. bootstrap of trade sequences; ruin = equity ≤ `ruinLevel` at any point. */
export function ruinMonteCarlo(
  multipliers: readonly number[],
  length: number,
  paths: number,
  random: () => number,
  ruinLevel = 0.1,
): RuinResult {
  let ruined = 0;
  let halved = 0;
  const finals: number[] = [];
  for (let p = 0; p < paths; p += 1) {
    let equity = 1;
    let isRuined = false;
    let isHalved = false;
    for (let t = 0; t < length; t += 1) {
      equity *= multipliers[Math.floor(random() * multipliers.length)];
      if (equity <= 0.5) isHalved = true;
      if (equity <= ruinLevel) {
        isRuined = true;
        break;
      }
    }
    if (isRuined) ruined += 1;
    if (isHalved) halved += 1;
    finals.push(isRuined ? 0 : equity);
  }
  finals.sort((a, b) => a - b);
  return {
    length,
    paths,
    ruinProbability: ruined / paths,
    halfProbability: halved / paths,
    medianFinal: finals[Math.floor(finals.length / 2)],
  };
}

// ---------------------------------------------------------------- day-aggregated statistics

/**
 * Running sums per UTC day for large samples (millions of events or control trades): the
 * day-block bootstrap of a mean only needs each day's sum and count.
 */
export class DayAggregate {
  private readonly days = new Map<string, [number, number]>();

  add(day: string, value: number): void {
    const entry = this.days.get(day);
    if (entry) {
      entry[0] += value;
      entry[1] += 1;
    } else this.days.set(day, [value, 1]);
  }

  /** Day entries within [from, to] (inclusive `YYYY-MM-DD`). */
  slice(from: string, to: string): [number, number][] {
    const out: [number, number][] = [];
    for (const [day, entry] of this.days) if (day >= from && day <= to) out.push(entry);
    return out;
  }
}

export interface DayCi {
  readonly mean: number;
  readonly low: number;
  readonly high: number;
  readonly n: number;
  readonly days: number;
}

function resampledMean(entries: readonly [number, number][], random: () => number): number {
  let sum = 0;
  let count = 0;
  for (let d = 0; d < entries.length; d += 1) {
    const entry = entries[Math.floor(random() * entries.length)];
    sum += entry[0];
    count += entry[1];
  }
  return count === 0 ? Number.NaN : sum / count;
}

function totals(entries: readonly [number, number][]): { sum: number; n: number } {
  let sum = 0;
  let n = 0;
  for (const [s, c] of entries) {
    sum += s;
    n += c;
  }
  return { sum, n };
}

/** Day-block bootstrap CI of the mean (or of mean(a) − mean(b) when `b` is given). */
export function dayBootstrapCi(
  a: readonly [number, number][],
  random: () => number,
  options: { iterations?: number; confidence?: number; b?: readonly [number, number][] } = {},
): DayCi {
  const iterations = options.iterations ?? 2000;
  const confidence = options.confidence ?? 0.95;
  const ta = totals(a);
  const tb = options.b ? totals(options.b) : undefined;
  const estimate = ta.sum / ta.n - (tb ? tb.sum / tb.n : 0);
  if (a.length < 2 || (options.b && options.b.length < 2)) {
    return { mean: estimate, low: Number.NaN, high: Number.NaN, n: ta.n, days: a.length };
  }
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const value = resampledMean(a, random) - (options.b ? resampledMean(options.b, random) : 0);
    if (Number.isFinite(value)) samples.push(value);
  }
  samples.sort((x, y) => x - y);
  const alpha = (1 - confidence) / 2;
  const at = (q: number): number =>
    samples.length === 0
      ? Number.NaN
      : samples[Math.min(samples.length - 1, Math.floor(q * samples.length))];
  return { mean: estimate, low: at(alpha), high: at(1 - alpha), n: ta.n, days: a.length };
}
