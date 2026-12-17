/**
 * Funding-aware strategies for the candle backtester (funding carry study v1,
 * docs/research/reports/2026-12-funding-carry-v1.md).
 *
 * Every signal reads funding through `StrategyContext.funding`, which only exposes events
 * already published at the close of the current bar (the rate of the interval ending at
 * T is known at T). Trailing funding is measured in calendar time — the sum of the rates
 * of the events in (close − N days, close] — so a symbol that switched from 8h to 4h
 * intervals is not double counted.
 *
 * - `xsCarryStrategy` (variant A): dollar-neutral cross-section, short the highest
 *   trailing funding, long the lowest (fixed sizing: targets are weights).
 * - `fundingFilterStrategy` (variant A): wraps a signal strategy and skips or halves the
 *   positions whose expected funding cost is extreme.
 * - `hedgeStrategy` / `cashCarryDecider` (variant B): long spot + short perp of equal
 *   notional per symbol (spot legs are panel symbols with the `.SPOT` suffix).
 * - Controls: random cross-section with the same turnover, random filter mask and random
 *   on/off carry (run-shuffled with `randomizedSignals`).
 */
import { seededRandom } from '../lib/stats';
import { DAY_MS, HOUR_MS } from './bars';
import type { FundingHistory, Strategy, StrategyContext, Targets } from './engine';

export const SPOT_SUFFIX = '.SPOT';

/** Panel symbol of the spot leg of `base`. */
export function spotSymbol(base: string): string {
  return `${base}${SPOT_SUFFIX}`;
}

/**
 * True when the funding history covers the whole trailing window ending at `endMs`
 * (first event no later than one 8h interval after the window start).
 */
export function fundingWindowCovered(
  funding: FundingHistory,
  endMs: number,
  lookbackDays: number,
): boolean {
  return funding.length > 0 && funding.timeMs[0] <= endMs - lookbackDays * DAY_MS + 8 * HOUR_MS;
}

/** Sum of the funding rates with timestamp in (endMs − lookbackDays, endMs]. */
export function trailingFundingSum(
  funding: FundingHistory,
  endMs: number,
  lookbackDays: number,
): number {
  const startMs = endMs - lookbackDays * DAY_MS;
  let sum = 0;
  for (let i = funding.length - 1; i >= 0; i -= 1) {
    const time = funding.timeMs[i];
    if (time <= startMs) break;
    if (time <= endMs) sum += funding.rate[i];
  }
  return sum;
}

/** Trailing funding annualized (sum over the window / days × 365); NaN if not covered. */
export function trailingFundingAnnual(
  context: StrategyContext,
  symbol: string,
  lookbackDays: number,
): number {
  const funding = context.funding(symbol);
  if (!fundingWindowCovered(funding, context.closeTimeMs, lookbackDays)) return Number.NaN;
  return (trailingFundingSum(funding, context.closeTimeMs, lookbackDays) / lookbackDays) * 365;
}

/** Optional per-bar recording of a strategy's internal state (1/0 matrices by symbol). */
export type Recorder = Record<string, Float64Array>;

function record(recorder: Recorder | undefined, symbol: string, index: number, value: number) {
  const column = recorder?.[symbol];
  if (column && index < column.length) column[index] = value;
}

export function emptyRecorder(symbols: readonly string[], bars: number): Recorder {
  const out: Recorder = {};
  for (const symbol of symbols) out[symbol] = new Float64Array(bars).fill(Number.NaN);
  return out;
}

export interface XsCarryOptions {
  readonly lookbackDays: number;
  /** Σ|weight| of the book (half long, half short). */
  readonly grossWeight: number;
  /** Share of the eligible symbols in each leg (1/3 = tertiles). */
  readonly fraction: number;
  /** Long the HIGHEST funding and short the lowest (inverted-signal control). */
  readonly inverted?: boolean;
  /** Receives 1 for eligible symbols (0 otherwise) at each evaluated bar. */
  readonly eligibleRecorder?: Recorder;
}

/**
 * Cross-sectional funding carry: rank eligible symbols (listed and with a covered funding
 * window) by trailing funding; short the top `k = ⌊n·fraction⌋`, long the bottom k, each
 * with weight grossWeight / (2k). Fewer than 1/fraction eligible symbols → flat.
 */
export function xsCarryStrategy(name: string, options: XsCarryOptions): Strategy {
  return {
    name,
    create(symbols) {
      return (context): Targets => {
        const ranked: { symbol: string; value: number }[] = [];
        for (const symbol of symbols) {
          const listed = context.history(symbol).length > 0;
          const value = listed
            ? trailingFundingAnnual(context, symbol, options.lookbackDays)
            : Number.NaN;
          const eligible = Number.isFinite(value);
          record(options.eligibleRecorder, symbol, context.index, eligible ? 1 : 0);
          if (eligible) ranked.push({ symbol, value });
        }
        const targets: Record<string, number> = {};
        const k = Math.floor(ranked.length * options.fraction);
        if (k < 1) return targets;
        ranked.sort((a, b) => a.value - b.value || a.symbol.localeCompare(b.symbol));
        const weight = options.grossWeight / (2 * k);
        const lowSign = options.inverted ? -1 : 1;
        for (let i = 0; i < k; i += 1) {
          targets[ranked[i].symbol] = lowSign * weight;
          targets[ranked[ranked.length - 1 - i].symbol] = -lowSign * weight;
        }
        return targets;
      };
    },
  };
}

export interface FundingFilterOptions {
  readonly lookbackDays: number;
  /** Annualized trailing funding beyond which a position is considered too expensive. */
  readonly thresholdAnnual: number;
  readonly action: 'skip' | 'half';
  /**
   * Inverted control: filter the positions that would RECEIVE extreme funding (longs when
   * funding < −θ, shorts when funding > θ) instead of those that would pay it.
   */
  readonly inverted?: boolean;
  /** Receives 1 where the filter acted (0 otherwise) at each evaluated bar. */
  readonly maskRecorder?: Recorder;
}

export function applyFilterAction(signal: number, action: 'skip' | 'half'): number {
  return action === 'skip' ? 0 : signal / 2;
}

/**
 * Wraps a signal strategy (targets in [−1, 1]): a long is filtered when trailing funding
 * > θ (longs pay), a short when trailing funding < −θ (shorts pay).
 */
export function fundingFilterStrategy(
  name: string,
  inner: Strategy,
  options: FundingFilterOptions,
): Strategy {
  return {
    name,
    create(symbols) {
      const step = inner.create(symbols);
      return (context): Targets => {
        const raw = step(context);
        const targets: Record<string, number> = {};
        for (const symbol of symbols) {
          const signal = raw[symbol];
          if (!Number.isFinite(signal) || signal === 0) {
            targets[symbol] = 0;
            record(options.maskRecorder, symbol, context.index, 0);
            continue;
          }
          const annual = trailingFundingAnnual(context, symbol, options.lookbackDays);
          const theta = options.thresholdAnnual;
          const paysExtreme = (signal > 0 && annual > theta) || (signal < 0 && annual < -theta);
          const receivesExtreme = (signal > 0 && annual < -theta) || (signal < 0 && annual > theta);
          const filtered = options.inverted ? receivesExtreme : paysExtreme;
          record(options.maskRecorder, symbol, context.index, filtered ? 1 : 0);
          targets[symbol] = filtered ? applyFilterAction(signal, options.action) : signal;
        }
        return targets;
      };
    },
  };
}

/** Applies a precomputed filter mask (`mask[symbol][t] === 1`) to a signal strategy. */
export function maskedStrategy(
  name: string,
  inner: Strategy,
  mask: Readonly<Record<string, Float64Array>>,
  action: 'skip' | 'half',
): Strategy {
  return {
    name,
    create(symbols) {
      const step = inner.create(symbols);
      return (context): Targets => {
        const raw = step(context);
        const targets: Record<string, number> = {};
        for (const symbol of symbols) {
          const signal = Number.isFinite(raw[symbol]) ? raw[symbol] : 0;
          const masked = mask[symbol]?.[context.index] === 1;
          targets[symbol] = masked && signal !== 0 ? applyFilterAction(signal, action) : signal;
        }
        return targets;
      };
    },
  };
}

/**
 * Random cross-section with the same turnover as a recorded XS book: at each evaluated
 * bar the random book replaces as many long (short) names as the real book did, with
 * names drawn at random among the eligible ones, and keeps the same leg size and weight.
 * `weights[symbol][t]` is the real book (NaN where not evaluated); `eligible` the
 * eligibility recorded by `xsCarryStrategy`.
 */
export function randomXsWeights(
  weights: Readonly<Record<string, Float64Array>>,
  eligible: Readonly<Record<string, Float64Array>>,
  seed: number,
): Record<string, Float64Array> {
  const random = seededRandom(seed);
  const symbols = Object.keys(weights).sort();
  const n = symbols.length === 0 ? 0 : weights[symbols[0]].length;
  const out: Record<string, Float64Array> = {};
  for (const symbol of symbols) out[symbol] = new Float64Array(n).fill(Number.NaN);
  const pick = <T>(items: T[]): T => items.splice(Math.floor(random() * items.length), 1)[0];
  let realLong = new Set<string>();
  let realShort = new Set<string>();
  let randomLong: string[] = [];
  let randomShort: string[] = [];
  for (let t = 0; t < n; t += 1) {
    if (!symbols.some((symbol) => Number.isFinite(weights[symbol][t]))) continue;
    const long = new Set(symbols.filter((symbol) => weights[symbol][t] > 0));
    const short = new Set(symbols.filter((symbol) => weights[symbol][t] < 0));
    const pool = symbols.filter((symbol) => eligible[symbol]?.[t] === 1);
    const k = long.size;
    let weight = 0;
    for (const symbol of symbols) weight = Math.max(weight, Math.abs(weights[symbol][t] || 0));
    const newLong = [...long].filter((symbol) => !realLong.has(symbol)).length;
    const newShort = [...short].filter((symbol) => !realShort.has(symbol)).length;
    randomLong = randomLong.filter((symbol) => pool.includes(symbol));
    randomShort = randomShort.filter((symbol) => pool.includes(symbol));
    for (let i = 0; i < newLong && randomLong.length > 0; i += 1) pick(randomLong);
    for (let i = 0; i < newShort && randomShort.length > 0; i += 1) pick(randomShort);
    while (randomLong.length > k) pick(randomLong);
    while (randomShort.length > short.size) pick(randomShort);
    const free = pool.filter(
      (symbol) => !randomLong.includes(symbol) && !randomShort.includes(symbol),
    );
    while (randomLong.length < k && free.length > 0) randomLong.push(pick(free));
    while (randomShort.length < short.size && free.length > 0) randomShort.push(pick(free));
    for (const symbol of symbols) out[symbol][t] = 0;
    for (const symbol of randomLong) out[symbol][t] = weight;
    for (const symbol of randomShort) out[symbol][t] = -weight;
    realLong = long;
    realShort = short;
  }
  return out;
}

/** Decides, at each bar, whether the hedge of `base` is on. Called for eligible bases only. */
export type HedgeDecider = (base: string, context: StrategyContext) => boolean;

export interface HedgeOptions {
  readonly bases: readonly string[];
  /** Funding window that must be covered for a base to be eligible. */
  readonly lookbackDays: number;
  /**
   * Capital needed per unit of hedged notional: spot notional (1) + perp margin (1/L).
   * 1.5 = short perp at 2× leverage on its margin.
   */
  readonly capitalPerNotional: number;
  /** Receives 1 when the hedge is on (0 when off) for eligible bases. */
  readonly stateRecorder?: Recorder;
}

/**
 * Two-leg cash-and-carry book (fixed sizing): equity is split in equal slots over the
 * eligible bases (spot and perp listed, funding window covered); an active base holds
 * spot +h and perp −h with h = slot / capitalPerNotional. Idle slots stay in cash.
 */
export function hedgeStrategy(
  name: string,
  options: HedgeOptions,
  createDecider: () => HedgeDecider,
): Strategy {
  return {
    name,
    create() {
      const decide = createDecider();
      return (context): Targets => {
        const eligible = options.bases.filter(
          (base) =>
            context.history(base).length > 0 &&
            context.history(spotSymbol(base)).length > 0 &&
            fundingWindowCovered(context.funding(base), context.closeTimeMs, options.lookbackDays),
        );
        const targets: Record<string, number> = {};
        if (eligible.length === 0) return targets;
        const hedge = 1 / eligible.length / options.capitalPerNotional;
        for (const base of options.bases) {
          if (!eligible.includes(base)) {
            record(options.stateRecorder, base, context.index, 0);
            continue;
          }
          const on = decide(base, context);
          record(options.stateRecorder, base, context.index, on ? 1 : 0);
          if (!on) continue;
          targets[spotSymbol(base)] = hedge;
          targets[base] = -hedge;
        }
        return targets;
      };
    },
  };
}

/**
 * Carry rule with hysteresis: switch on when trailing annualized funding > `enterAnnual`,
 * off when it falls below `exitAnnual`.
 */
export function cashCarryDecider(
  lookbackDays: number,
  enterAnnual: number,
  exitAnnual: number,
): () => HedgeDecider {
  return () => {
    const state = new Map<string, boolean>();
    return (base, context) => {
      const annual = trailingFundingAnnual(context, base, lookbackDays);
      let on = state.get(base) ?? false;
      if (!on && annual > enterAnnual) on = true;
      else if (on && annual < exitAnnual) on = false;
      state.set(base, on);
      return on;
    };
  };
}

export const alwaysOnDecider = (): HedgeDecider => () => true;

/** Replays a recorded on/off matrix (`matrix[base][t] === 1` = on). */
export function matrixDecider(matrix: Readonly<Record<string, Float64Array>>): () => HedgeDecider {
  return () => (base, context) => matrix[base]?.[context.index] === 1;
}
