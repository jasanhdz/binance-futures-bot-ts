/**
 * Helpers for testing a frozen candidate on extra history (trend spot-history study,
 * docs/research/reports/2026-12-trend-spot-history-v1.md):
 *
 * - `constantFundingEvents`: synthetic funding at a constant annual rate (spot has no
 *   funding; this approximates the premium a perpetual would have paid).
 * - `pooledReturnTest`: concatenates daily returns of disjoint periods and bootstraps the
 *   mean daily return and the Sharpe by calendar-month blocks.
 */
import type { FundingEvent } from '../lib/costs';
import { type ConfidenceInterval, blockBootstrapCi } from '../lib/stats';
import { DAY_MS, HOUR_MS } from './bars';
import { DAYS_PER_YEAR, annualizedSharpe } from './metrics';

/**
 * Funding events every `everyHours` (aligned to 00:00 UTC) in [fromMs, toMs] with
 * rate = annualRate / (365 · 24 / everyHours). A positive rate is paid by longs and
 * received by shorts in the backtester.
 */
export function constantFundingEvents(
  fromMs: number,
  toMs: number,
  annualRate: number,
  everyHours = 8,
): FundingEvent[] {
  if (!(everyHours > 0) || 24 % everyHours !== 0) {
    throw new Error(`everyHours must divide 24, got ${everyHours}`);
  }
  const step = everyHours * HOUR_MS;
  const rate = annualRate / ((DAYS_PER_YEAR * 24) / everyHours);
  const events: FundingEvent[] = [];
  for (let t = Math.ceil(fromMs / step) * step; t <= toMs; t += step) {
    events.push({ timeMs: t, rate });
  }
  return events;
}

export interface ReturnSegment {
  readonly label: string;
  /** UTC days `YYYY-MM-DD`, aligned with `returns`. */
  readonly days: readonly string[];
  readonly returns: readonly number[];
}

export interface PooledTest {
  readonly days: number;
  readonly months: number;
  /** Mean daily return annualized (×365) with its CI. */
  readonly meanReturn: ConfidenceInterval;
  readonly sharpe: ConfidenceInterval;
  /** Compounded return of the concatenated series. */
  readonly totalReturn: number;
}

/** Pooled month-block bootstrap over disjoint segments (overlapping days are rejected). */
export function pooledReturnTest(
  segments: readonly ReturnSegment[],
  options: { iterations?: number; seed?: number; confidence?: number } = {},
): PooledTest {
  const seen = new Set<string>();
  const blocked: { block: string; value: number }[] = [];
  for (const segment of segments) {
    if (segment.days.length !== segment.returns.length) {
      throw new Error(`segment ${segment.label}: days and returns differ in length`);
    }
    segment.days.forEach((day, i) => {
      if (seen.has(day)) throw new Error(`day ${day} appears in more than one segment`);
      seen.add(day);
      blocked.push({ block: day.slice(0, 7), value: segment.returns[i] });
    });
  }
  const bootstrap = {
    iterations: options.iterations ?? 2000,
    seed: options.seed ?? 1,
    confidence: options.confidence ?? 0.95,
  };
  const mean = blockBootstrapCi(blocked, bootstrap);
  const sharpe = blockBootstrapCi(blocked, { ...bootstrap, statistic: annualizedSharpe });
  return {
    days: blocked.length,
    months: mean.blocks,
    meanReturn: {
      ...mean,
      estimate: mean.estimate * DAYS_PER_YEAR,
      low: mean.low * DAYS_PER_YEAR,
      high: mean.high * DAYS_PER_YEAR,
    },
    sharpe,
    totalReturn: blocked.reduce((acc, { value }) => acc * (1 + value), 1) - 1,
  };
}

/** First UTC day (`YYYY-MM-DD`) of a timestamp. */
export function utcDayOf(timeMs: number): string {
  return new Date(Math.floor(timeMs / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}
