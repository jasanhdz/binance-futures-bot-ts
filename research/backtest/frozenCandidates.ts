/**
 * Frozen definitions shared by the trend-following v1 and funding carry v1 studies and by
 * the monthly candidate monitor (research/monitor/).
 *
 * The two candidates frozen by those studies — `ens-1d-LS` (trend v1) and `xs-7d-r1d`
 * (funding carry v1) — are re-run every month WITHOUT retuning. Their parameters live
 * here, are imported by the study CLIs themselves, and are pinned by a hash in
 * `frozenCandidates.test.ts`: changing anything below makes that test fail on purpose.
 */
import type { CostConfig, SizingConfig } from './engine';
import type { TrendRule } from './strategies';
import { ENS_1D_LS as TREND_ENS_1D_LS, TREND_V1_RULES, trendV1Sizing } from './trendCandidate';

/** Universe U12 of both studies (chosen in 2026; survivorship bias documented). */
export const U12: readonly string[] = Object.freeze([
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
export const U2: readonly string[] = Object.freeze(['BTCUSDT', 'ETHUSDT']);

/** Study periods (pre-registered). */
export const DATA_FROM = '2020-01-01';
export const IS_PERIOD: readonly [string, string] = Object.freeze(['2020-01-01', '2023-12-31']);
export const OOS_FROM = '2024-01-01';

/**
 * Trend rules and sizing of the trend study. Single source of truth: `trendCandidate.ts`
 * (re-exported here under the names the monitor and the funding study use).
 */
export const TREND_RULES = TREND_V1_RULES;
export const trendSizing: (intervalMs: number) => Partial<SizingConfig> = trendV1Sizing;

/** Fixed-weight sizing of the funding study (`xs` and benchmarks). */
export const FIXED_SIZING: Partial<SizingConfig> = Object.freeze({
  mode: 'fixed',
  maxGrossLeverage: 2,
  rebalanceBand: 0.25,
});

/** Base perpetual costs of both studies: taker 5 bps + slippage 3 bps per side, real funding. */
export const PERP_BASE_COSTS: CostConfig = Object.freeze({
  takerFeeBps: 5,
  slippageBps: 3,
  slippageVolCoef: 0,
  fundingMultiplier: 1,
});

/** Frozen trend candidate: 6-rule daily ensemble, long/short, U12 (trend study v1, H1). */
export interface FrozenTrendCandidate {
  readonly id: 'ens-1d-LS';
  readonly study: string;
  readonly intervalMs: number;
  readonly longOnly: boolean;
  readonly universe: readonly string[];
  readonly subsetUniverse: readonly string[];
  readonly rules: readonly TrendRule[];
  readonly sizing: Partial<SizingConfig>;
  readonly costs: CostConfig;
}

/**
 * Same rules, sizing and costs objects as `ENS_1D_LS` in `trendCandidate.ts` (the trend
 * study, the spot-history study and the monitor all run that definition), plus the study
 * link and universes the monitor needs.
 */
export const ENS_1D_LS: FrozenTrendCandidate = Object.freeze({
  id: 'ens-1d-LS',
  study: 'docs/research/reports/2026-12-trend-following-v1.md',
  intervalMs: TREND_ENS_1D_LS.intervalMs,
  longOnly: TREND_ENS_1D_LS.longOnly,
  universe: U12,
  subsetUniverse: U2,
  rules: TREND_ENS_1D_LS.rules,
  sizing: TREND_ENS_1D_LS.sizing,
  costs: TREND_ENS_1D_LS.costs,
});

/** Frozen cross-sectional funding carry candidate (funding carry study v1, HA). */
export interface FrozenXsCandidate {
  readonly id: 'xs-7d-r1d';
  readonly study: string;
  readonly universe: readonly string[];
  /** Trailing funding window used for the ranking. */
  readonly lookbackDays: number;
  /** Strategy evaluated every N daily bars. */
  readonly rebalanceEvery: number;
  readonly grossWeight: number;
  readonly fraction: number;
  readonly sizing: Partial<SizingConfig>;
  readonly costs: CostConfig;
}

export const XS_7D_R1D: FrozenXsCandidate = Object.freeze({
  id: 'xs-7d-r1d',
  study: 'docs/research/reports/2026-12-funding-carry-v1.md',
  universe: U12,
  lookbackDays: 7,
  rebalanceEvery: 1,
  grossWeight: 1,
  fraction: 1 / 3,
  sizing: FIXED_SIZING,
  costs: PERP_BASE_COSTS,
});

/** Deterministic JSON of a value with sorted object keys (for hashing frozen definitions). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
