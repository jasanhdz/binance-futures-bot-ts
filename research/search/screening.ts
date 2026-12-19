/**
 * Generic stage-1 screening harness of the broad search v1
 * (docs/research/reports/2026-12-broad-search-v1-prereg.md):
 * cell (signal rule) → trades → gross statistics → matched random controls → gate.
 *
 * In-sample only: the window is fixed to 2020-01-01 → 2023-12-31 and anything that would
 * read 2024 or later is refused (`assertInSample`).
 */
import type { FundingEvent } from '../lib/costs';
import {
  type BlockedValue,
  blockBootstrapCi,
  clusteredMeanTest,
  holmAdjust,
  mean,
  quantile,
  seededRandom,
  utcDay,
} from '../lib/stats';
import { percentileRank } from '../backtest/controls';
import { DAY_MS, type Series, WEEK_MS, indexAt, utcHour } from './series';

// ---------------------------------------------------------------- in-sample guard

export const IS_FROM = '2020-01-01';
export const IS_TO = '2023-12-31';
export const IS_FROM_MS = Date.parse(`${IS_FROM}T00:00:00Z`);
/** Exclusive end of the in-sample window (2024-01-01T00:00Z). */
export const IS_END_MS = Date.parse(`${IS_TO}T00:00:00Z`) + DAY_MS;

/**
 * Throws unless `[from, to]` (inclusive `YYYY-MM-DD` days) lies inside the in-sample
 * window. The out-of-sample period (2024-01 → 2026-11) must not be computed in stage 1.
 */
export function assertInSample(from: string, to: string): { fromMs: number; endMs: number } {
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to))
    throw new Error('dates must be YYYY-MM-DD');
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs)
    throw new Error(`invalid date range ${from} → ${to}`);
  if (fromMs < IS_FROM_MS || toMs + DAY_MS > IS_END_MS)
    throw new Error(
      `stage-1 screening is in-sample only (${IS_FROM} → ${IS_TO}); refusing ${from} → ${to}`,
    );
  return { fromMs, endMs: toMs + DAY_MS };
}

/** `YYYY-MM` months of the window; refuses any month after 2023-12. */
export function inSampleMonths(fromMs: number, endMs: number): string[] {
  if (endMs > IS_END_MS || fromMs < IS_FROM_MS) throw new Error('months outside the in-sample');
  const months: string[] = [];
  const d = new Date(fromMs);
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth();
  while (Date.UTC(y, m, 1) < endMs) {
    months.push(`${y}-${String(m + 1).padStart(2, '0')}`);
    m += 1;
    if (m === 12) {
      m = 0;
      y += 1;
    }
  }
  return months;
}

// ---------------------------------------------------------------- data access

export type BarInterval = '1m' | '5m' | '1h' | '4h' | '1d';

export interface Dataset {
  readonly symbols: readonly string[];
  /** Exclusive end of the loaded data (≤ IS_END_MS). */
  readonly endMs: number;
  bars(symbol: string, interval: BarInterval): Series | undefined;
  premium(symbol: string): Series | undefined;
  funding(symbol: string): readonly FundingEvent[];
  /** Per-dataset memo for derived arrays shared by a family's cells and controls. */
  memo<T>(key: string, build: () => T): T;
}

// ---------------------------------------------------------------- cells and trades

export type Side = 1 | -1;

export interface Trade {
  /** Symbol, pair (`A/B`) or basket label. */
  readonly symbol: string;
  readonly side: Side;
  readonly entryMs: number;
  readonly exitMs: number;
  readonly grossBps: number;
}

export interface CellRun {
  readonly trades: Trade[];
  /** Mean ½·Σ|Δw| per rebalance (cross-sectional families); undefined = 1 per trade. */
  readonly avgTurnover?: number;
}

export type ControlSpec =
  | {
      readonly kind: 'matched';
      /** Interval of the series the trades were priced on. */
      readonly interval: BarInterval;
      /** Draw the control entry at the same UTC hour (false for time-of-day families). */
      readonly matchHour: boolean;
    }
  | {
      readonly kind: 'custom';
      readonly generate: (data: Dataset, run: CellRun, random: () => number) => Trade[];
    };

export interface Cell {
  readonly id: string;
  readonly family: string;
  readonly description: string;
  /** Taker round-trip cost (fees + slippage) in bps of gross notional. */
  readonly roundTripBps: number;
  /** Optimistic maker-entry round trip, reported only (short-horizon families). */
  readonly makerRoundTripBps?: number;
  /** Bootstrap / clustering block: 1 = UTC day, 7 = 7-day block (holdings ≥ 1 day). */
  readonly blockDays: 1 | 7;
  /** Cost is multiplied by the run's average turnover (cross-sectional families). */
  readonly costScalesWithTurnover?: boolean;
  readonly control: ControlSpec;
  run(data: Dataset): CellRun;
}

// ---------------------------------------------------------------- matched controls

/** Gross bps of a single-leg trade entered at bar `e` and exited at bar `x` opens. */
export function legTrade(series: Series, side: Side, e: number, x: number): Trade {
  return {
    symbol: series.symbol,
    side,
    entryMs: series.t[e],
    exitMs: series.t[x],
    grossBps: side * (series.o[x] / series.o[e] - 1) * 10_000,
  };
}

function hourBuckets(series: Series): Int32Array[] {
  const counts = new Array<number>(24).fill(0);
  for (let i = 0; i < series.t.length; i += 1) counts[utcHour(series.t[i])] += 1;
  const buckets = counts.map((count) => new Int32Array(count));
  const fill = new Array<number>(24).fill(0);
  for (let i = 0; i < series.t.length; i += 1) {
    const hour = utcHour(series.t[i]);
    buckets[hour][fill[hour]] = i;
    fill[hour] += 1;
  }
  return buckets;
}

const MAX_DRAWS = 50;

/**
 * One control trade per signal trade: same symbol, side and holding, entry at a random
 * bar of the same series (same UTC hour when `matchHour`). Trades whose exit bar is
 * missing after `MAX_DRAWS` attempts are skipped.
 */
export function matchedControls(
  data: Dataset,
  trades: readonly Trade[],
  interval: BarInterval,
  matchHour: boolean,
  random: () => number,
): Trade[] {
  const out: Trade[] = [];
  for (const trade of trades) {
    const series = data.bars(trade.symbol, interval);
    if (!series || series.t.length < 2) continue;
    const holding = trade.exitMs - trade.entryMs;
    const pool = matchHour
      ? data.memo(`hours:${interval}:${trade.symbol}`, () => hourBuckets(series))[
          utcHour(trade.entryMs)
        ]
      : undefined;
    for (let draw = 0; draw < MAX_DRAWS; draw += 1) {
      const e = pool
        ? pool[Math.floor(random() * pool.length)]
        : Math.floor(random() * series.t.length);
      if (e === undefined) break;
      const x = indexAt(series, series.t[e] + holding);
      if (x < 0) continue;
      out.push(legTrade(series, trade.side, e, x));
      break;
    }
  }
  return out;
}

export function controlTrades(
  data: Dataset,
  cell: Cell,
  run: CellRun,
  random: () => number,
): Trade[] {
  const spec = cell.control;
  if (spec.kind === 'matched')
    return matchedControls(data, run.trades, spec.interval, spec.matchHour, random);
  return spec.generate(data, run, random);
}

/** Mean gross bps of the controls of each seed (seeds 1..n). Deterministic. */
export function controlMeans(data: Dataset, cell: Cell, run: CellRun, seeds: number): number[] {
  const means: number[] = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    const random = seededRandom(seed * 7919 + 17);
    const trades = controlTrades(data, cell, run, random);
    means.push(trades.length === 0 ? Number.NaN : mean(trades.map((t) => t.grossBps)));
  }
  return means;
}

// ---------------------------------------------------------------- statistics and gate

export const GATE = Object.freeze({
  alpha: 0.05,
  controlPercentile: 0.95,
  costMultiple: 1.5,
  minPositiveYears: 2,
  minTradesPerYear: 10,
  years: [2020, 2021, 2022, 2023] as const,
});

export function blockKey(entryMs: number, blockDays: 1 | 7): string {
  return blockDays === 1 ? utcDay(entryMs) : `w${Math.floor(entryMs / WEEK_MS)}`;
}

export interface CellStats {
  readonly id: string;
  readonly family: string;
  readonly description: string;
  readonly trades: number;
  readonly blocks: number;
  readonly meanBps: number;
  readonly ciLow: number;
  readonly ciHigh: number;
  readonly z: number;
  readonly pOneSided: number;
  readonly controlP95: number;
  readonly controlPercentile: number;
  readonly costBps: number;
  readonly makerCostBps?: number;
  readonly avgTurnover: number;
  readonly costMultiple: number;
  readonly yearMeans: Record<string, number>;
  readonly yearTrades: Record<string, number>;
  readonly positiveYears: number;
  readonly meanHoldingHours: number;
}

export function cellStats(cell: Cell, run: CellRun, controls: readonly number[]): CellStats {
  const blocked: BlockedValue[] = run.trades.map((t) => ({
    block: blockKey(t.entryMs, cell.blockDays),
    value: t.grossBps,
  }));
  const test = clusteredMeanTest(blocked);
  const ci = blockBootstrapCi(blocked, { iterations: 2000, seed: 1 });
  const turnover = run.avgTurnover ?? 1;
  const costBps = cell.costScalesWithTurnover ? cell.roundTripBps * turnover : cell.roundTripBps;
  const yearMeans: Record<string, number> = {};
  const yearTrades: Record<string, number> = {};
  let positiveYears = 0;
  for (const year of GATE.years) {
    const values = run.trades
      .filter((t) => new Date(t.entryMs).getUTCFullYear() === year)
      .map((t) => t.grossBps);
    yearTrades[year] = values.length;
    yearMeans[year] = values.length === 0 ? Number.NaN : mean(values);
    if (values.length >= GATE.minTradesPerYear && yearMeans[year] > 0) positiveYears += 1;
  }
  const finiteControls = controls.filter((x) => Number.isFinite(x));
  return {
    id: cell.id,
    family: cell.family,
    description: cell.description,
    trades: run.trades.length,
    blocks: test.clusters,
    meanBps: test.mean,
    ciLow: ci.low,
    ciHigh: ci.high,
    z: test.z,
    pOneSided: test.pOneSided,
    controlP95: finiteControls.length === 0 ? Number.NaN : quantile(finiteControls, 0.95),
    controlPercentile: percentileRank(test.mean, controls),
    costBps,
    ...(cell.makerRoundTripBps !== undefined ? { makerCostBps: cell.makerRoundTripBps } : {}),
    avgTurnover: turnover,
    costMultiple: test.mean / costBps,
    yearMeans,
    yearTrades,
    positiveYears,
    meanHoldingHours:
      run.trades.length === 0
        ? Number.NaN
        : mean(run.trades.map((t) => (t.exitMs - t.entryMs) / 3_600_000)),
  };
}

export interface GateResult extends CellStats {
  readonly pHolm: number;
  readonly passA: boolean;
  readonly passB: boolean;
  readonly passC: boolean;
  readonly passD: boolean;
  readonly pass: boolean;
}

/**
 * Applies the pre-registered gate. Holm is computed over `declaredCells` p-values; cells
 * not present in `stats` (subset runs) count as p = 1, which is conservative.
 */
export function applyGate(stats: readonly CellStats[], declaredCells: number): GateResult[] {
  if (stats.length > declaredCells) throw new Error('more evaluated cells than declared');
  const padded = [
    ...stats.map((s) => s.pOneSided),
    ...new Array<number>(declaredCells - stats.length).fill(1),
  ];
  const adjusted = holmAdjust(padded);
  return stats.map((s, i) => {
    const pHolm = adjusted[i];
    const passA = s.meanBps > 0 && pHolm < GATE.alpha;
    const passB = s.controlPercentile >= GATE.controlPercentile;
    const passC = s.meanBps >= GATE.costMultiple * s.costBps;
    const passD = s.positiveYears >= GATE.minPositiveYears;
    return { ...s, pHolm, passA, passB, passC, passD, pass: passA && passB && passC && passD };
  });
}
