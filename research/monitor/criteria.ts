/**
 * Pure pieces of the candidate monitor: evaluation windows, the pre-registered decision
 * criteria of each study (C1–C6 for `ens-1d-LS`, C1–C5 for `xs-7d-r1d`), a simple power
 * estimate for C1, and the month-over-month direction ("se acerca / se aleja").
 *
 * The criteria are copied from the studies' pre-registrations and are NOT tuned here.
 * The only adaptation is C5 of the funding study ("net return > 0 in at least 2 of the 3
 * OOS years"), applied to longer windows as "in at least 2/3 of the calendar years of the
 * window" (rounded up), which is exactly the original rule for 3 years.
 */
import type { ConfidenceInterval } from '../lib/stats';
import { lastDayOfMonth } from '../backtest/bars';
import { OOS_FROM } from '../backtest/frozenCandidates';
import { STUDY_LAST_MONTH, addMonths } from './monitorData';

export type WindowId = 'live' | 'post';

export interface EvaluationWindow {
  readonly id: WindowId;
  /** Spanish label for reports. */
  readonly label: string;
  readonly from: string;
  readonly to: string;
}

/**
 * Evaluation windows at `asOf` (`YYYY-MM`): the live OOS (2024-01 → as-of, the studies' OOS
 * extended with new data) and the post-study window (2026-12 → as-of, only data that did not
 * exist when the candidates were frozen; `undefined` while there is none).
 */
export function monitorWindows(asOf: string): {
  live: EvaluationWindow;
  post?: EvaluationWindow;
} {
  const to = lastDayOfMonth(asOf);
  const postFrom = `${addMonths(STUDY_LAST_MONTH, 1)}-01`;
  return {
    live: { id: 'live', label: 'OOS vivo', from: OOS_FROM, to },
    post: postFrom <= to ? { id: 'post', label: 'Post-estudio', from: postFrom, to } : undefined,
  };
}

/** Elements of a day-indexed series inside [from, to] (inclusive, `YYYY-MM-DD`). */
export function sliceWindow<T>(
  days: readonly string[],
  values: readonly T[],
  window: { from: string; to: string },
): { days: string[]; values: T[] } {
  const outDays: string[] = [];
  const outValues: T[] = [];
  for (let i = 0; i < days.length; i += 1) {
    if (days[i] < window.from || days[i] > window.to) continue;
    outDays.push(days[i]);
    outValues.push(values[i]);
  }
  return { days: outDays, values: outValues };
}

export interface CriterionResult {
  readonly id: string;
  /** Spanish description with the threshold. */
  readonly label: string;
  readonly pass: boolean;
  /** Observed value, formatted for the report. */
  readonly value: string;
}

const fmt = (value: number, digits = 2) =>
  Number.isFinite(value) ? value.toFixed(digits).replace('-', '−').replace('.', ',') : 'n/d';
const fmtPct = (value: number, digits = 1) =>
  Number.isFinite(value) ? `${fmt(value * 100, digits)} %` : 'n/d';
const finiteAnd = (value: number, test: (v: number) => boolean) =>
  Number.isFinite(value) && test(value);

export interface TrendCriteriaInput {
  /** Annualized lower bound of the 95 % CI of the mean daily net return. */
  readonly meanLow: number;
  /** Percentile of the window Sharpe among the RANDOM seeds (0–1). */
  readonly randomPercentile: number;
  readonly maxDrawdown: number;
  /** Net total return of the same configuration on U2 (BTC + ETH) in the window. */
  readonly subsetTotalReturn: number;
  /** (fees + slippage + funding) / gross PnL; NaN when gross ≤ 0. */
  readonly costShareOfGross: number;
  readonly isSharpe: number;
}

/** Trend-following v1, criteria C1–C6 (report section 1, "Criterios de decisión"). */
export function evaluateTrendCriteria(input: TrendCriteriaInput): CriterionResult[] {
  return [
    {
      id: 'C1',
      label: 'Límite inferior del IC 95 % del rendimiento medio > 0',
      pass: finiteAnd(input.meanLow, (v) => v > 0),
      value: fmtPct(input.meanLow),
    },
    {
      id: 'C2',
      label: 'Sharpe ≥ percentil 95 de los controles RANDOM',
      pass: finiteAnd(input.randomPercentile, (v) => v >= 0.95),
      value: `percentil ${fmt(input.randomPercentile * 100, 1)}`,
    },
    {
      id: 'C3',
      label: 'Drawdown máximo < 35 %',
      pass: finiteAnd(input.maxDrawdown, (v) => v < 0.35),
      value: fmtPct(input.maxDrawdown),
    },
    {
      id: 'C4',
      label: 'Misma configuración en BTC + ETH con rendimiento total > 0',
      pass: finiteAnd(input.subsetTotalReturn, (v) => v > 0),
      value: fmtPct(input.subsetTotalReturn),
    },
    {
      id: 'C5',
      label: 'Costes < 30 % del PnL bruto',
      pass: finiteAnd(input.costShareOfGross, (v) => v < 0.3),
      value: fmtPct(input.costShareOfGross),
    },
    {
      id: 'C6',
      label: 'Sharpe IS (2020–2023) > 0',
      pass: finiteAnd(input.isSharpe, (v) => v > 0),
      value: fmt(input.isSharpe),
    },
  ];
}

export interface XsCriteriaInput {
  readonly meanLow: number;
  readonly randomPercentile: number;
  readonly maxDrawdown: number;
  /** (fees + slippage) / (price PnL + funding received); NaN when that is ≤ 0. */
  readonly tradingCostShare: number;
  readonly positiveYears: number;
  readonly years: number;
  readonly isSharpe: number;
}

/** Positive calendar years required by C5 of the funding study for a window of `years`. */
export function requiredPositiveYears(years: number): number {
  return Math.ceil((2 / 3) * years);
}

/** Funding carry v1, criteria C1–C5 (report section 1, "Criterios de decisión"). */
export function evaluateXsCriteria(input: XsCriteriaInput): CriterionResult[] {
  const required = requiredPositiveYears(input.years);
  return [
    {
      id: 'C1',
      label: 'Límite inferior del IC 95 % del rendimiento medio > 0',
      pass: finiteAnd(input.meanLow, (v) => v > 0),
      value: fmtPct(input.meanLow),
    },
    {
      id: 'C2',
      label: 'Sharpe ≥ percentil 95 de las carteras aleatorias (RANDOM-XS)',
      pass: finiteAnd(input.randomPercentile, (v) => v >= 0.95),
      value: `percentil ${fmt(input.randomPercentile * 100, 1)}`,
    },
    {
      id: 'C3',
      label: 'Drawdown máximo < 35 %',
      pass: finiteAnd(input.maxDrawdown, (v) => v < 0.35),
      value: fmtPct(input.maxDrawdown),
    },
    {
      id: 'C4',
      label: 'Costes de operar < 30 % del PnL antes de costes',
      pass: finiteAnd(input.tradingCostShare, (v) => v < 0.3),
      value: fmtPct(input.tradingCostShare),
    },
    {
      id: 'C5',
      label: 'Rendimiento > 0 en ≥ 2/3 de los años de la ventana y Sharpe IS > 0',
      pass: input.years > 0 && input.positiveYears >= required && input.isSharpe > 0,
      value: `${input.positiveYears} de ${input.years} años (mín. ${required}); Sharpe IS ${fmt(input.isSharpe)}`,
    },
  ];
}

export interface CriteriaTally {
  readonly passed: number;
  readonly total: number;
  readonly allPass: boolean;
  readonly failed: readonly string[];
}

export function tally(criteria: readonly CriterionResult[]): CriteriaTally {
  const failed = criteria.filter((c) => !c.pass).map((c) => c.id);
  return {
    passed: criteria.length - failed.length,
    total: criteria.length,
    allPass: criteria.length > 0 && failed.length === 0,
    failed,
  };
}

const Z_95 = 1.959963984540054;
const DAYS_PER_MONTH = 365 / 12;

/**
 * Simple power estimate for C1: if the mean return and its volatility stay as they are,
 * the CI half-width shrinks with 1/√T, so C1 passes once T ≥ T_now · (z·se / mean)², with
 * `se` read from the current month-block bootstrap CI. Returns 0 when C1 already passes and
 * `null` when the mean is ≤ 0 (C1 cannot pass at the current Sharpe).
 */
export function monthsUntilC1(meanCi: ConfidenceInterval, days: number): number | null {
  const { estimate, low, high } = meanCi;
  if (!Number.isFinite(estimate) || !Number.isFinite(low) || !Number.isFinite(high)) return null;
  if (low > 0) return 0;
  if (estimate <= 0 || days <= 0) return null;
  const se = (high - low) / (2 * Z_95);
  const neededDays = days * ((Z_95 * se) / estimate) ** 2;
  return Math.max(1, Math.ceil((neededDays - days) / DAYS_PER_MONTH));
}

export type Direction = 'se acerca' | 'se aleja' | 'sin cambios' | 'línea base';

/** Minimum change of the annualized C1 lower bound that counts as movement (1 pp). */
export const DIRECTION_TOLERANCE = 0.01;

/**
 * Month-over-month direction on the live OOS window: more criteria passed (or, with the
 * same count, a C1 lower bound at least 1 pp higher) → "se acerca"; the opposite → "se
 * aleja"; otherwise "sin cambios". No previous measurement → "línea base".
 */
export function direction(
  current: { passed: number; meanLow: number },
  previous: { passed: number; meanLow: number } | undefined,
): Direction {
  if (!previous) return 'línea base';
  if (current.passed > previous.passed) return 'se acerca';
  if (current.passed < previous.passed) return 'se aleja';
  const delta = current.meanLow - previous.meanLow;
  if (!Number.isFinite(delta)) return 'sin cambios';
  if (delta >= DIRECTION_TOLERANCE) return 'se acerca';
  if (delta <= -DIRECTION_TOLERANCE) return 'se aleja';
  return 'sin cambios';
}
