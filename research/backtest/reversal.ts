/**
 * Event-driven reversal research (hypothesis H4, docs/research/reports/2026-12-reversal-v1.md).
 *
 * Works on a 1h panel. At the CLOSE of hourly bar t an event is detected only from data
 * published by then (prices up to close_t, open-interest snapshots stamped at least
 * `OI_PUBLICATION_LAG_MS` before close_t, funding rates settled at or before close_t).
 * The trade enters at the OPEN of bar t+1 against the move, and exits at the open of bar
 * t+1+H (or at the open after the first hourly close that breaches the stop).
 *
 * Trades have a fixed notional (no resizing while open): per-trade returns are in bps of
 * the entry notional; `dailyPortfolioReturns` turns them into the daily returns of a
 * book that allocates a fixed fraction of equity to each trade.
 */
import { type FundingEvent, fundingCostBps } from '../lib/costs';
import { seededRandom } from '../lib/stats';
import type { Panel } from './bars';
import { DAY_MS, HOUR_MS } from './bars';

/** OI snapshots are used only if stamped at least this long before the decision time. */
export const OI_PUBLICATION_LAG_MS = 5 * 60_000;
/** ...and not older than this (otherwise the OI value is treated as missing). */
export const OI_MAX_STALENESS_MS = 20 * 60_000;
/** Base funding rate per interval on Binance USD-M (0.01 %). */
export const BASE_FUNDING_RATE = 0.0001;

export type Family = 'E1' | 'E2' | 'E3';

export interface EventSpec {
  readonly id: string;
  readonly family: Family;
  /** |window return| / (σ_1h · √W) threshold. */
  readonly k: number;
  /** Window W of the price shock, in hours. */
  readonly windowHours: number;
  /** E2: open interest (contracts) must fall at least this fraction over the window. */
  readonly oiDrop?: number;
  /** E3: funding tail (0.05 = top/bottom 5 % of the trailing distribution). */
  readonly fundingTail?: number;
  /** Trailing returns used for σ (hours), measured before the window. */
  readonly volLookbackHours: number;
  /** De-clustering: at most one event per symbol per this many hours. */
  readonly cooldownHours: number;
}

/** Hourly columns of one symbol, read from a 1h panel. */
export interface HourlySeries {
  readonly symbol: string;
  readonly openTimeMs: Float64Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  /** 1 when the bar is a forward-filled gap (or has zero volume): not tradeable. */
  readonly filled: Uint8Array;
  readonly firstIndex: number;
}

export function hourlySeries(panel: Panel, symbol: string): HourlySeries {
  if (panel.intervalMs !== HOUR_MS) throw new Error('reversal study needs a 1h panel');
  const s = panel.series[symbol];
  if (!s) throw new Error(`symbol ${symbol} not in panel`);
  const n = panel.openTimeMs.length;
  const filled = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const v = s.volume[i];
    filled[i] = !(v > 0) ? 1 : 0;
  }
  return {
    symbol,
    openTimeMs: panel.openTimeMs,
    open: s.open,
    high: s.high,
    low: s.low,
    close: s.close,
    filled,
    firstIndex: s.firstIndex,
  };
}

/**
 * Rolling standard deviation of 1h log returns: `out[j]` uses the `lookback` returns
 * r_{j−lookback+1..j} (r_i = ln(C_i / C_{i−1})); NaN until enough history exists.
 */
export function rollingVol(series: HourlySeries, lookback: number): Float64Array {
  const n = series.close.length;
  const out = new Float64Array(n).fill(Number.NaN);
  const r = new Float64Array(n);
  for (let i = series.firstIndex + 1; i < n; i += 1) {
    r[i] = Math.log(series.close[i] / series.close[i - 1]);
  }
  let sum = 0;
  let sumSq = 0;
  for (let i = series.firstIndex + 1; i < n; i += 1) {
    sum += r[i];
    sumSq += r[i] * r[i];
    const drop = i - lookback;
    if (drop > series.firstIndex) {
      sum -= r[drop];
      sumSq -= r[drop] * r[drop];
    }
    if (i - series.firstIndex >= lookback) {
      const m = sum / lookback;
      const variance = Math.max(0, (sumSq - lookback * m * m) / (lookback - 1));
      out[i] = Math.sqrt(variance);
    }
  }
  return out;
}

/** Sorted open-interest snapshots of one symbol. */
export interface OpenInterestSeries {
  readonly timeMs: Float64Array;
  readonly openInterest: Float64Array;
}

/**
 * Open interest known at decision time `decisionMs`: the latest snapshot stamped in
 * [decisionMs − OI_MAX_STALENESS_MS, decisionMs − OI_PUBLICATION_LAG_MS]; NaN otherwise.
 */
export function openInterestAt(series: OpenInterestSeries, decisionMs: number): number {
  const limit = decisionMs - OI_PUBLICATION_LAG_MS;
  let lo = 0;
  let hi = series.timeMs.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series.timeMs[mid] <= limit) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return Number.NaN;
  if (series.timeMs[found] < decisionMs - OI_MAX_STALENESS_MS) return Number.NaN;
  const value = series.openInterest[found];
  return value > 0 ? value : Number.NaN;
}

/** Index of the last funding event with time ≤ `timeMs` (−1 if none). */
function lastEventAtOrBefore(events: readonly FundingEvent[], timeMs: number): number {
  let lo = 0;
  let hi = events.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].timeMs <= timeMs) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

export interface FundingExtreme {
  /** Latest settled rate at decision time. */
  readonly rate: number;
  /** +1 crowded long (rate above the upper tail), −1 crowded short, 0 neither. */
  readonly crowd: -1 | 0 | 1;
}

/**
 * Classifies the latest settled funding rate (time ≤ decisionMs) against the trailing
 * year of settled rates (time in (decisionMs − 365 d, decisionMs]). Crowded long when the
 * rate is above max(upper-tail quantile, base rate 0.01 %); crowded short when it is below
 * min(lower-tail quantile, 0). Needs ≥ 180 days of funding history; otherwise undefined.
 */
export function fundingExtremeAt(
  events: readonly FundingEvent[],
  decisionMs: number,
  tail: number,
): FundingExtreme | undefined {
  const last = lastEventAtOrBefore(events, decisionMs);
  if (last < 0 || events[0].timeMs > decisionMs - 180 * DAY_MS) return undefined;
  const from = decisionMs - 365 * DAY_MS;
  const window: number[] = [];
  for (let i = last; i >= 0 && events[i].timeMs > from; i -= 1) window.push(events[i].rate);
  window.sort((a, b) => a - b);
  const q = (p: number): number => {
    const position = (window.length - 1) * p;
    const lo = Math.floor(position);
    const hi = Math.ceil(position);
    return window[lo] + (window[hi] - window[lo]) * (position - lo);
  };
  const rate = events[last].rate;
  if (rate > Math.max(q(1 - tail), BASE_FUNDING_RATE)) return { rate, crowd: 1 };
  if (rate < Math.min(q(tail), 0)) return { rate, crowd: -1 };
  return { rate, crowd: 0 };
}

export interface ReversalEvent {
  readonly symbol: string;
  /** Index of the decision bar t (the event is known at its close). */
  readonly index: number;
  /** Close time of bar t. */
  readonly timeMs: number;
  /** Trade side: −sign(window return) (fade the move). */
  readonly side: 1 | -1;
  /** Window log return. */
  readonly windowReturn: number;
  /** Window return in units of σ_1h · √W. */
  readonly z: number;
  /** σ_1h used for the event (trailing, measured before the window). */
  readonly sigma: number;
  readonly oiChange?: number;
  readonly fundingRate?: number;
}

export interface DetectionInputs {
  readonly openInterest?: OpenInterestSeries;
  readonly funding?: readonly FundingEvent[];
  /** Precomputed `rollingVol(series, spec.volLookbackHours)` (optional, for speed). */
  readonly vol?: Float64Array;
  /** Largest hold that will be simulated (events too close to the end are dropped). */
  readonly maxHoldHours: number;
}

/**
 * Detects the events of `spec` in one symbol, in time order, applying the de-clustering
 * cooldown. Every input is read only up to the decision time of each bar.
 */
export function detectEvents(
  series: HourlySeries,
  spec: EventSpec,
  inputs: DetectionInputs,
): ReversalEvent[] {
  const n = series.close.length;
  const W = spec.windowHours;
  const vol = inputs.vol ?? rollingVol(series, spec.volLookbackHours);
  const events: ReversalEvent[] = [];
  let nextAllowed = 0;
  const start = series.firstIndex + spec.volLookbackHours + W;
  for (let t = start; t + 1 + inputs.maxHoldHours < n; t += 1) {
    if (t < nextAllowed) continue;
    const sigma = vol[t - W];
    if (!(sigma > 0)) continue;
    const windowReturn = Math.log(series.close[t] / series.close[t - W]);
    const z = windowReturn / (sigma * Math.sqrt(W));
    if (!(Math.abs(z) >= spec.k)) continue;
    let gap = series.filled[t + 1] === 1;
    for (let i = t - W + 1; i <= t && !gap; i += 1) gap = series.filled[i] === 1;
    if (gap) continue;
    const timeMs = series.openTimeMs[t] + HOUR_MS;
    const side: 1 | -1 = windowReturn > 0 ? -1 : 1;
    let oiChange: number | undefined;
    let fundingRate: number | undefined;
    if (spec.family === 'E2') {
      if (!inputs.openInterest || spec.oiDrop === undefined) continue;
      const now = openInterestAt(inputs.openInterest, timeMs);
      const before = openInterestAt(inputs.openInterest, timeMs - W * HOUR_MS);
      oiChange = now / before - 1;
      if (!(oiChange <= -spec.oiDrop)) continue;
    } else if (spec.family === 'E3') {
      if (!inputs.funding || spec.fundingTail === undefined) continue;
      const extreme = fundingExtremeAt(inputs.funding, timeMs, spec.fundingTail);
      if (!extreme) continue;
      // The move must go against the crowded side: a drop with crowded longs (→ buy),
      // a rally with crowded shorts (→ sell).
      if (!((extreme.crowd === 1 && z < 0) || (extreme.crowd === -1 && z > 0))) continue;
      fundingRate = extreme.rate;
    }
    events.push({
      symbol: series.symbol,
      index: t,
      timeMs,
      side,
      windowReturn,
      z,
      sigma,
      ...(oiChange !== undefined ? { oiChange } : {}),
      ...(fundingRate !== undefined ? { fundingRate } : {}),
    });
    nextAllowed = t + spec.cooldownHours;
  }
  return events;
}

/**
 * Cumulative funding per bar: out[i] = Σ rate of the events with time ≤ openTimeMs[i], so
 * the funding of a position held over (open_e, open_x] is out[x] − out[e].
 */
export function fundingCumulative(
  series: HourlySeries,
  events: readonly FundingEvent[],
): Float64Array {
  const n = series.openTimeMs.length;
  const out = new Float64Array(n);
  let j = 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    while (j < events.length && events[j].timeMs <= series.openTimeMs[i]) {
      sum += events[j].rate;
      j += 1;
    }
    out[i] = sum;
  }
  return out;
}

export interface TradeCosts {
  /** Taker fee per side (bps of notional). */
  readonly feeBps: number;
  /** Adverse slippage per side (bps of notional). */
  readonly slippageBps: number;
  /** 1 = real funding, 0 = ignore funding. */
  readonly fundingMultiplier: number;
}

export interface SimulatedTrade {
  readonly symbol: string;
  readonly side: 1 | -1;
  readonly decisionIndex: number;
  readonly entryIndex: number;
  /** Bar at whose open the trade exits. */
  readonly exitIndex: number;
  readonly entryTimeMs: number;
  readonly exitTimeMs: number;
  /** side · (exit open / entry open − 1), bps. */
  readonly grossBps: number;
  readonly feesBps: number;
  readonly slippageBps: number;
  /** Funding paid (positive = cost), bps of notional. */
  readonly fundingBps: number;
  readonly netBps: number;
  readonly stopped: boolean;
}

/**
 * Simulates one trade decided at the close of bar `decisionIndex`: entry at the next
 * open, exit after `holdHours` bars, or — with `stopFraction` — at the open after the
 * first hourly close whose adverse move from the entry open reaches `stopFraction`.
 * Returns undefined when the series ends before the exit.
 */
export function simulateTrade(
  series: HourlySeries,
  funding: readonly FundingEvent[] | Float64Array,
  decisionIndex: number,
  side: 1 | -1,
  holdHours: number,
  costs: TradeCosts,
  stopFraction?: number,
): SimulatedTrade | undefined {
  const entryIndex = decisionIndex + 1;
  let exitIndex = entryIndex + holdHours;
  if (exitIndex >= series.open.length) return undefined;
  const entry = series.open[entryIndex];
  if (!(entry > 0)) return undefined;
  let stopped = false;
  if (stopFraction !== undefined) {
    for (let b = entryIndex; b < exitIndex - 1; b += 1) {
      if (side * (series.close[b] / entry - 1) <= -stopFraction) {
        exitIndex = b + 1;
        stopped = true;
        break;
      }
    }
  }
  const exit = series.open[exitIndex];
  const entryTimeMs = series.openTimeMs[entryIndex];
  const exitTimeMs = series.openTimeMs[exitIndex];
  const grossBps = side * (exit / entry - 1) * 10_000;
  const feesBps = 2 * costs.feeBps;
  const slippageBps = 2 * costs.slippageBps;
  let fundingBps = 0;
  if (costs.fundingMultiplier !== 0) {
    const paid =
      funding instanceof Float64Array
        ? side * (funding[exitIndex] - funding[entryIndex]) * 10_000
        : fundingCostBps(side === 1 ? 'LONG' : 'SHORT', entryTimeMs, exitTimeMs, funding);
    fundingBps = costs.fundingMultiplier * paid;
  }
  return {
    symbol: series.symbol,
    side,
    decisionIndex,
    entryIndex,
    exitIndex,
    entryTimeMs,
    exitTimeMs,
    grossBps,
    feesBps,
    slippageBps,
    fundingBps,
    netBps: grossBps - feesBps - slippageBps - fundingBps,
    stopped,
  };
}

/**
 * Fade-signed cumulative gross return (bps) from the entry open to the close of each of
 * the next `maxHours` bars: out[h−1] = side · (close[e+h−1] / open[e] − 1). NaN past the end.
 */
export function eventPath(
  series: HourlySeries,
  decisionIndex: number,
  side: 1 | -1,
  maxHours: number,
): Float64Array {
  const out = new Float64Array(maxHours).fill(Number.NaN);
  const e = decisionIndex + 1;
  const entry = series.open[e];
  for (let h = 1; h <= maxHours; h += 1) {
    const b = e + h - 1;
    if (b >= series.close.length || !(entry > 0)) break;
    out[h - 1] = side * (series.close[b] / entry - 1) * 10_000;
  }
  return out;
}

/** UTC day of an instant; an instant exactly at 00:00 belongs to the previous day. */
export function dayOfInstant(timeMs: number): string {
  return new Date(timeMs - 1).toISOString().slice(0, 10);
}

/**
 * Daily returns of a book that puts `weight` × equity of notional in every trade (fixed
 * fraction, so the book is rescaled daily). Each trade contributes, on each UTC day, its
 * mark-to-market change (hourly closes, entry/exit at opens), its trading costs on the
 * entry and exit days and its funding on the settlement day, all as fractions of its
 * notional. Days without open trades have return 0 (cash, no interest). Returns
 * `days` (every UTC day from `fromDay` to `toDay`) and `returns`.
 */
export function dailyPortfolioReturns(
  trades: readonly SimulatedTrade[],
  seriesBySymbol: Readonly<Record<string, HourlySeries>>,
  fundingBySymbol: Readonly<Record<string, readonly FundingEvent[]>>,
  weight: number,
  costs: TradeCosts,
  fromDay: string,
  toDay: string,
): { days: string[]; returns: number[] } {
  const byDay = new Map<string, number>();
  const add = (timeMs: number, value: number): void => {
    const day = dayOfInstant(timeMs);
    byDay.set(day, (byDay.get(day) ?? 0) + value * weight);
  };
  for (const trade of trades) {
    const series = seriesBySymbol[trade.symbol];
    const entry = series.open[trade.entryIndex];
    const perSide = (costs.feeBps + costs.slippageBps) / 10_000;
    add(trade.entryTimeMs + 1, -perSide);
    let previous = 0;
    for (let b = trade.entryIndex; b < trade.exitIndex; b += 1) {
      const isLast = b === trade.exitIndex - 1;
      const price = isLast ? series.open[trade.exitIndex] : series.close[b];
      const value = trade.side * (price / entry - 1);
      add(series.openTimeMs[b] + HOUR_MS, value - previous);
      previous = value;
    }
    add(trade.exitTimeMs, -perSide);
    if (costs.fundingMultiplier !== 0) {
      const events = fundingBySymbol[trade.symbol] ?? [];
      for (
        let i = lastEventAtOrBefore(events, trade.entryTimeMs) + 1;
        i < events.length && events[i].timeMs <= trade.exitTimeMs;
        i += 1
      ) {
        add(events[i].timeMs, -costs.fundingMultiplier * trade.side * events[i].rate);
      }
    }
  }
  const days: string[] = [];
  const returns: number[] = [];
  const start = Date.parse(`${fromDay}T00:00:00Z`);
  const end = Date.parse(`${toDay}T00:00:00Z`);
  for (let t = start; t <= end; t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    days.push(day);
    returns.push(byDay.get(day) ?? 0);
  }
  return { days, returns };
}

/**
 * Random-time control: for each reference trade, a decision bar in the same symbol, the
 * same UTC hour of day and the same calendar year (drawn uniformly), keeping side and
 * hold. Returns decision indexes (−1 when no valid bar was found after 20 draws).
 */
export function randomTimeIndexes(
  references: readonly { symbol: string; decisionIndex: number }[],
  seriesBySymbol: Readonly<Record<string, HourlySeries>>,
  minIndexBySymbol: Readonly<Record<string, number>>,
  maxHoldHours: number,
  seed: number,
): number[] {
  const random = seededRandom(seed);
  return references.map(({ symbol, decisionIndex }) => {
    const series = seriesBySymbol[symbol];
    const t0 = series.openTimeMs[0];
    const year = new Date(series.openTimeMs[decisionIndex]).getUTCFullYear();
    const yearStart = Math.max(
      Math.ceil((Date.UTC(year, 0, 1) - t0) / HOUR_MS),
      minIndexBySymbol[symbol] ?? series.firstIndex,
    );
    const yearEnd = Math.min(
      Math.floor((Date.UTC(year + 1, 0, 1) - t0) / HOUR_MS) - 1,
      series.open.length - 2 - maxHoldHours,
    );
    const jMin = Math.ceil((yearStart - decisionIndex) / 24);
    const jMax = Math.floor((yearEnd - decisionIndex) / 24);
    if (jMax < jMin) return -1;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const j = jMin + Math.floor(random() * (jMax - jMin + 1));
      const index = decisionIndex + 24 * j;
      if (series.filled[index + 1] === 0) return index;
    }
    return -1;
  });
}
