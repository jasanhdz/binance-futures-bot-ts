/**
 * The frozen cross-sectional funding carry candidate `xs-7d-r1d` (H3, variant A1,
 * docs/research/reports/2026-12-funding-carry-v1.md): every day, rank the eligible perpetuals
 * of the study universe by trailing 7-day funding; short the third with the highest funding,
 * long the third with the lowest, ±1/(2k) each (gross 1×, dollar-neutral), 25 % no-trade
 * band, taker 5 bps + slippage 3 bps per side, real funding.
 *
 * Single source of truth for the bot (shadow strategy `funding_xs`) and for research
 * (`research/backtest/frozenCandidates.ts` re-exports it as `XS_7D_R1D`, whose hash
 * `frozenCandidates.test.ts` pins). Nothing here is configurable. A changed parameter is a
 * new hypothesis with its own pre-registration (PROTOCOL.md rule 8), not a fix.
 */
import { createHash } from 'node:crypto';
import type { CostConfig } from '../../portfolio/domain/PortfolioCosts';

/** Universe of the funding study (the same U12 as the trend study; chosen in 2026). */
export const FUNDING_XS_UNIVERSE: readonly string[] = Object.freeze([
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'LINKUSDT',
  'LTCUSDT',
  'AVAXUSDT',
  'DOTUSDT',
  'TRXUSDT',
]);

export interface FundingXsSizing {
  /** Targets are portfolio weights (notional / equity). */
  readonly mode: 'fixed';
  /** Cap on Σ|weight| (never binds at gross 1×). */
  readonly maxGrossLeverage: number;
  /** No-trade band: a same-sign position is resized only when |Δ| > band · |current|. */
  readonly rebalanceBand: number;
}

export interface FundingXsCandidate {
  readonly id: 'xs-7d-r1d';
  readonly study: string;
  readonly universe: readonly string[];
  /** Trailing funding window used for the ranking (calendar days). */
  readonly lookbackDays: number;
  /** Strategy evaluated every N daily bars. */
  readonly rebalanceEvery: number;
  /** Σ|weight| of the book (half long, half short). */
  readonly grossWeight: number;
  /** Share of the eligible symbols in each leg (1/3 = tertiles). */
  readonly fraction: number;
  readonly sizing: FundingXsSizing;
  readonly costs: CostConfig;
}

export const XS_7D_R1D: FundingXsCandidate = Object.freeze({
  id: 'xs-7d-r1d',
  study: 'docs/research/reports/2026-12-funding-carry-v1.md',
  universe: FUNDING_XS_UNIVERSE,
  lookbackDays: 7,
  rebalanceEvery: 1,
  grossWeight: 1,
  fraction: 1 / 3,
  sizing: Object.freeze({ mode: 'fixed', maxGrossLeverage: 2, rebalanceBand: 0.25 }),
  costs: Object.freeze({
    takerFeeBps: 5,
    slippageBps: 3,
    slippageVolCoef: 0,
    fundingMultiplier: 1,
  }),
});

/**
 * First day of the bot's kline cache for this strategy. Unlike the trend signals, the carry
 * ranking is stateless: it only needs to know which symbols are listed and the trailing
 * funding, so the bot does not replay history from 2020 (research does, with identical
 * targets for every day both cover).
 */
export const FUNDING_XS_HISTORY_ANCHOR_DAY = '2026-12-01';

/**
 * Funding cached before the first decision day: twice the lookback, so the trailing window
 * of the first decision is covered (and judged covered) exactly as in research.
 */
export const FUNDING_XS_FUNDING_HISTORY_DAYS = 14;

/** SHA-256 of the canonical JSON of the candidate (first 16 hex chars). */
export function fundingXsFingerprint(candidate: FundingXsCandidate = XS_7D_R1D): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
      );
    }
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(candidate)))
    .digest('hex')
    .slice(0, 16);
}
