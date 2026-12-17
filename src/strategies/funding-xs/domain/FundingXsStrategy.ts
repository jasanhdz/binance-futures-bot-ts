/**
 * The frozen funding carry `xs-7d-r1d` as a `PortfolioStrategy`. At the close of each daily
 * bar (the 00:00 UTC close is also a funding mark):
 *
 * - a symbol is eligible when it is listed (has a bar on or before the decision bar) and its
 *   published funding covers the trailing 7-day window;
 * - eligible symbols are ranked by trailing funding (ties by symbol); with n eligible,
 *   k = ⌊n/3⌋: short the k highest, long the k lowest, each ±1/(2k); fewer than 3 → flat;
 * - fixed sizing: targets are the weights, capped at the frozen gross (never binds at 1×).
 *
 * Same computation and floating-point order as research (`xsCarryStrategy` in
 * `research/backtest/funding.ts` on `runBacktest` with `mode: 'fixed'`). Stateless, so the
 * history only needs to start a few days before the first decision. Pure.
 */
import type {
  PortfolioHistory,
  PortfolioStrategy,
  PortfolioTargets,
} from '../../PortfolioStrategy';
import { capGrossLeverage } from '../../portfolio/domain/Rebalance';
import { trailingFundingAnnualAt } from './FundingCarry';
import { type FundingXsCandidate, XS_7D_R1D, fundingXsFingerprint } from './FundingXsDefinition';

const DAY_MS = 86_400_000;

export class FundingXsStrategy implements PortfolioStrategy {
  readonly id = 'FUNDING_XS' as const;
  readonly definitionHash: string;
  readonly intervalMs = DAY_MS;

  constructor(private readonly candidate: FundingXsCandidate = XS_7D_R1D) {
    if (candidate.sizing.mode !== 'fixed') throw new Error('FUNDING_XS_SIZING_MODE_UNSUPPORTED');
    if (candidate.rebalanceEvery !== 1) throw new Error('FUNDING_XS_REBALANCE_UNSUPPORTED');
    this.definitionHash = fundingXsFingerprint(candidate);
  }

  computeTargets(asOfCloseMs: number, history: PortfolioHistory): PortfolioTargets {
    return this.computeTargetSeries(asOfCloseMs, asOfCloseMs, history)[0];
  }

  computeTargetSeries(
    fromCloseMs: number,
    toCloseMs: number,
    history: PortfolioHistory,
  ): PortfolioTargets[] {
    if (history.intervalMs !== this.intervalMs)
      throw new Error('FUNDING_XS_HISTORY_INTERVAL_MISMATCH');
    const funding = history.funding;
    if (!funding) throw new Error('FUNDING_XS_HISTORY_WITHOUT_FUNDING');
    const n = history.openTimeMs.length;
    const indexOf = (closeMs: number): number =>
      n === 0
        ? -1
        : Math.round((closeMs - this.intervalMs - history.openTimeMs[0]) / this.intervalMs);
    const from = indexOf(fromCloseMs);
    const to = indexOf(toCloseMs);
    if (from < 0 || to >= n || from > to)
      throw new Error('FUNDING_XS_TARGET_RANGE_OUTSIDE_HISTORY');

    const { symbols, series } = history;
    const { lookbackDays, fraction, grossWeight } = this.candidate;
    const out: PortfolioTargets[] = [];
    for (let t = from; t <= to; t += 1) {
      const closeMs = history.openTimeMs[t] + this.intervalMs;
      const ranked: { symbol: string; value: number }[] = [];
      for (const symbol of symbols) {
        const listed = series[symbol].firstIndex <= t;
        const events = funding[symbol];
        const value =
          listed && events ? trailingFundingAnnualAt(events, closeMs, lookbackDays) : Number.NaN;
        if (Number.isFinite(value)) ranked.push({ symbol, value });
      }
      const raw: Record<string, number> = {};
      const k = Math.floor(ranked.length * fraction);
      if (k >= 1) {
        ranked.sort((a, b) => a.value - b.value || a.symbol.localeCompare(b.symbol));
        const weight = grossWeight / (2 * k);
        for (let i = 0; i < k; i += 1) {
          raw[ranked[i].symbol] = weight;
          raw[ranked[ranked.length - 1 - i].symbol] = -weight;
        }
      }
      const signals: Record<string, number> = {};
      const weights: Record<string, number> = {};
      for (const symbol of symbols) {
        const value = raw[symbol];
        signals[symbol] = Number.isFinite(value) ? value : 0;
        weights[symbol] =
          Number.isFinite(value) && t >= series[symbol].firstIndex ? (value as number) : 0;
      }
      capGrossLeverage(weights, symbols, this.candidate.sizing.maxGrossLeverage);
      let gross = 0;
      for (const symbol of symbols) gross += Math.abs(weights[symbol]);
      out.push({ index: t, asOfCloseMs: closeMs, signals, weights, grossExposure: gross });
    }
    return out;
  }
}
