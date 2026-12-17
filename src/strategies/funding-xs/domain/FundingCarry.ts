/**
 * Trailing funding of the carry candidate, shared with research
 * (`research/backtest/funding.ts` re-exports these): same loops, same floating-point order.
 *
 * Funding is measured in calendar time — the sum of the rates of the events in
 * (end − N days, end] — so a symbol that switched from 8h to 4h intervals is not double
 * counted. The rate of the interval ending at T is known at T. Pure.
 */
import type { FundingSeries } from '../../PortfolioStrategy';
import { DAY_MS, HOUR_MS } from '../../portfolio/domain/DailyBars';

/**
 * True when the funding history covers the whole trailing window ending at `endMs`
 * (first event no later than one 8h interval after the window start).
 */
export function fundingWindowCovered(
  funding: FundingSeries,
  endMs: number,
  lookbackDays: number,
): boolean {
  return funding.length > 0 && funding.timeMs[0] <= endMs - lookbackDays * DAY_MS + 8 * HOUR_MS;
}

/** Sum of the funding rates with timestamp in (endMs − lookbackDays, endMs]. */
export function trailingFundingSum(
  funding: FundingSeries,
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

/** Events published up to `closeMs` (timestamp ≤ closeMs) of a sorted series (no copy). */
export function publishedFunding(funding: FundingSeries, closeMs: number): FundingSeries {
  let lo = 0;
  let hi = funding.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (funding.timeMs[mid] <= closeMs) lo = mid + 1;
    else hi = mid;
  }
  return { length: lo, timeMs: funding.timeMs, rate: funding.rate };
}

/**
 * Trailing funding annualized (sum over the window / days × 365) from the events published
 * up to `closeMs`; NaN when the window is not covered.
 */
export function trailingFundingAnnualAt(
  funding: FundingSeries,
  closeMs: number,
  lookbackDays: number,
): number {
  const published = publishedFunding(funding, closeMs);
  if (!fundingWindowCovered(published, closeMs, lookbackDays)) return Number.NaN;
  return (trailingFundingSum(published, closeMs, lookbackDays) / lookbackDays) * 365;
}
