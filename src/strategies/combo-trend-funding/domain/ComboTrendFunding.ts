/**
 * Pre-registered combination H6 (docs/research/reports/2026-12-combo-trend-funding-v1-prereg.md,
 * committed before this code): a derived paper portfolio of the two frozen sleeves, the
 * trend-ensemble (`ens-1d-LS`) and funding-xs (`xs-7d-r1d`) paper books. Frozen construction:
 *
 * - weights for day D: w_T = (1/σ_T) / (1/σ_T + 1/σ_F), w_F = 1 − w_T, with σ the sample
 *   standard deviation of the last 60 paired daily returns of each sleeve up to D−1;
 *   50/50 while fewer than 20 paired returns exist or when a σ is 0;
 * - daily rebalance between sleeves at the 00:00 UTC close; between closes the weights drift
 *   with the sleeves' returns;
 * - reallocation cost on day D: Σ_s |w_s(D) − w_s,drifted(D−1)| · G_s(D−1) · 8 bps, with G_s
 *   the sleeve's gross exposure at the close of D−1 (none on the first day: new capital);
 * - r_C(D) = w_T r_T + w_F r_F − cost; base day = first day ≥ 2026-12-18 with both sleeves.
 *
 * Pure: the application layer feeds it the sleeves' persisted day records, in order.
 * Nothing here is configurable; a change is a new hypothesis (PROTOCOL.md rule 8).
 */
import { createHash } from 'node:crypto';

export interface ComboDefinition {
  readonly id: string;
  readonly prereg: string;
  readonly sleeves: readonly string[];
  readonly startDay: string;
  readonly volLookbackDays: number;
  readonly minObservations: number;
  readonly rebalanceCostBps: number;
}

export const COMBO_TREND_FUNDING_V1: ComboDefinition = Object.freeze({
  id: 'combo-trend-funding-v1',
  prereg: 'docs/research/reports/2026-12-combo-trend-funding-v1-prereg.md',
  sleeves: Object.freeze(['ens-1d-LS', 'xs-7d-r1d']),
  /** First possible base day (forward-only evaluation after the pre-registration). */
  startDay: '2026-12-18',
  volLookbackDays: 60,
  minObservations: 20,
  /** Taker 5 bps + slippage 3 bps, the sleeves' own costs. */
  rebalanceCostBps: 8,
});

/** SHA-256 of the canonical JSON of the construction (first 16 hex chars). */
export function comboFingerprint(definition: ComboDefinition = COMBO_TREND_FUNDING_V1): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
      );
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(definition)))
    .digest('hex')
    .slice(0, 16);
}

/** What the combination reads from one sleeve's day record. */
export interface SleeveDay {
  /** Return of the day (close D−1 → close D), net of the sleeve's costs and funding. */
  readonly dailyReturn: number;
  /** Gross exposure at the close of D (Σ|notional| / equity). */
  readonly grossExposure: number;
}

export interface SleevePair<T> {
  readonly trend: T;
  readonly funding: T;
}

export interface ComboBookState {
  equity: number;
  peakEquity: number;
  /** Paired daily returns since the base day (last `volLookbackDays` kept). */
  history: { trend: number[]; funding: number[] };
  /** Weights at the last close after drifting with that day's returns (null on the base day). */
  drifted: { trend: number; funding: number } | null;
  /** Sleeves' gross exposure at the last close. */
  gross: { trend: number; funding: number };
}

export interface ComboStep {
  readonly weights: SleevePair<number>;
  readonly grossReturn: number;
  readonly rebalanceCost: number;
  readonly dailyReturn: number;
  readonly equity: number;
  readonly drawdown: number;
}

function sampleStd(values: readonly number[]): number {
  if (values.length < 2) return Number.NaN;
  let sum = 0;
  for (const value of values) sum += value;
  const average = sum / values.length;
  let squares = 0;
  for (const value of values) squares += (value - average) ** 2;
  return Math.sqrt(squares / (values.length - 1));
}

/** Target weights for the next day from the paired returns known so far. */
export function comboWeights(
  history: { readonly trend: readonly number[]; readonly funding: readonly number[] },
  definition: ComboDefinition = COMBO_TREND_FUNDING_V1,
): SleevePair<number> {
  if (history.trend.length < definition.minObservations) return { trend: 0.5, funding: 0.5 };
  const sa = sampleStd(history.trend.slice(-definition.volLookbackDays));
  const sb = sampleStd(history.funding.slice(-definition.volLookbackDays));
  if (!(sa > 0) || !(sb > 0)) return { trend: 0.5, funding: 0.5 };
  const trend = 1 / sa / (1 / sa + 1 / sb);
  return { trend, funding: 1 - trend };
}

/** Book at the base day's close: capital allocated, no return yet. */
export function startComboBook(base: SleevePair<SleeveDay>, equity: number): ComboBookState {
  return {
    equity,
    peakEquity: equity,
    history: { trend: [], funding: [] },
    drifted: null,
    gross: { trend: base.trend.grossExposure, funding: base.funding.grossExposure },
  };
}

/** Advances the book by one paired day (mutates `state`). */
export function stepComboBook(
  state: ComboBookState,
  day: SleevePair<SleeveDay>,
  definition: ComboDefinition = COMBO_TREND_FUNDING_V1,
): ComboStep {
  const weights = comboWeights(state.history, definition);
  const rebalanceCost = state.drifted
    ? ((Math.abs(weights.trend - state.drifted.trend) * state.gross.trend +
        Math.abs(weights.funding - state.drifted.funding) * state.gross.funding) *
        definition.rebalanceCostBps) /
      10_000
    : 0;
  const rT = day.trend.dailyReturn;
  const rF = day.funding.dailyReturn;
  const grossReturn = weights.trend * rT + weights.funding * rF;
  const dailyReturn = grossReturn - rebalanceCost;
  state.equity *= 1 + dailyReturn;
  state.peakEquity = Math.max(state.peakEquity, state.equity);
  state.drifted = {
    trend: (weights.trend * (1 + rT)) / (1 + grossReturn),
    funding: (weights.funding * (1 + rF)) / (1 + grossReturn),
  };
  state.gross = { trend: day.trend.grossExposure, funding: day.funding.grossExposure };
  state.history.trend.push(rT);
  state.history.funding.push(rF);
  const keep = definition.volLookbackDays;
  if (state.history.trend.length > keep) {
    state.history.trend.splice(0, state.history.trend.length - keep);
    state.history.funding.splice(0, state.history.funding.length - keep);
  }
  return {
    weights,
    grossReturn,
    rebalanceCost,
    dailyReturn,
    equity: state.equity,
    drawdown: state.equity / state.peakEquity - 1,
  };
}

/**
 * Whole combination from two aligned day series (same days, base first): reports and
 * the weekly tracking recompute it from research re-runs with this same function.
 */
export function comboSeries(
  days: readonly string[],
  trend: readonly SleeveDay[],
  funding: readonly SleeveDay[],
  equity: number,
  definition: ComboDefinition = COMBO_TREND_FUNDING_V1,
): { day: string; step: ComboStep | null; equity: number }[] {
  if (days.length === 0) return [];
  const state = startComboBook({ trend: trend[0], funding: funding[0] }, equity);
  const out: { day: string; step: ComboStep | null; equity: number }[] = [
    { day: days[0], step: null, equity },
  ];
  for (let i = 1; i < days.length; i += 1) {
    const step = stepComboBook(state, { trend: trend[i], funding: funding[i] }, definition);
    out.push({ day: days[i], step, equity: step.equity });
  }
  return out;
}
