/**
 * The frozen trend candidate `ens-1d-LS` (H1, docs/research/reports/2026-12-trend-following-v1.md)
 * and its long-only sibling: rules, sizing and cost model. Single source of truth for the
 * bot (shadow strategy `trend_ensemble`) and for research (`research/backtest/trendCandidate.ts`
 * and `frozenCandidates.ts` re-export it), so both run exactly the same definition.
 *
 * Nothing here is configurable: `candidateFingerprint` hashes the full definition and tests
 * in research pin it (`f6ae7b1b09934df4` for LS), so any parameter change fails loudly. A
 * changed parameter is a new hypothesis with its own pre-registration (PROTOCOL.md rule 8).
 */
import { createHash } from 'node:crypto';
import { DAY_MS } from './TrendBars';
import type { TrendRule } from './TrendSignals';

export interface CostConfig {
  /** Taker fee per side, bps of traded notional (no rebates). */
  readonly takerFeeBps: number;
  /** Adverse slippage per side, bps of traded notional. */
  readonly slippageBps: number;
  /** Extra slippage = coef × trailing per-bar volatility (bps). 0 disables it. */
  readonly slippageVolCoef: number;
  /** Multiplier on funding cash flows (1 = actual, 0 = ignore funding). */
  readonly fundingMultiplier: number;
  /** Per-symbol taker fee overrides (bps), e.g. a spot leg priced at spot fees. */
  readonly takerFeeBpsBySymbol?: Readonly<Record<string, number>>;
}

/** Base perpetual costs of the studies: taker 5 bps + slippage 3 bps per side, real funding. */
export const DEFAULT_COSTS: CostConfig = Object.freeze({
  takerFeeBps: 5,
  slippageBps: 3,
  slippageVolCoef: 0,
  fundingMultiplier: 1,
});

export interface SizingConfig {
  /**
   * `fixed`: targets are portfolio weights (notional / equity).
   * `volTarget`: targets are signals; weight_i = signal_i · targetVol / σ_i / N, then
   * (optionally) scaled so the portfolio's trailing volatility equals `targetVol`.
   */
  readonly mode: 'fixed' | 'volTarget';
  /** Annualized volatility target (0.2 = 20 %). */
  readonly targetVol: number;
  /** Trailing bars used to estimate volatility and covariance. */
  readonly volLookbackBars: number;
  /** Scale inverse-vol weights to the portfolio target using the trailing covariance. */
  readonly portfolioScaling: boolean;
  /** Cap on Σ|weight|; never above `HARD_MAX_GROSS_LEVERAGE`. */
  readonly maxGrossLeverage: number;
  /** Recompute the covariance every N bars (1 = every bar). */
  readonly covarianceEveryBars: number;
  /**
   * No-trade band: an existing same-sign position is resized only when
   * |target − current| > band · |current|. Entries, exits and flips always trade.
   */
  readonly rebalanceBand: number;
}

/** Rules with lengths in days; `build(barsPerDay)` converts them to bars of the interval. */
export const TREND_V1_RULES: readonly { id: string; build: (bpd: number) => TrendRule }[] = [
  { id: 'tsmom20', build: (b) => ({ kind: 'tsmom', lookback: 20 * b }) },
  { id: 'tsmom60', build: (b) => ({ kind: 'tsmom', lookback: 60 * b }) },
  { id: 'tsmom120', build: (b) => ({ kind: 'tsmom', lookback: 120 * b }) },
  { id: 'don20-10', build: (b) => ({ kind: 'donchian', entry: 20 * b, exit: 10 * b }) },
  { id: 'don55-20', build: (b) => ({ kind: 'donchian', entry: 55 * b, exit: 20 * b }) },
  { id: 'ema20-100', build: (b) => ({ kind: 'ema', fast: 20 * b, slow: 100 * b }) },
];

/** v1 sizing: inverse-vol (60 days) scaled to 20 % portfolio vol, ≤ 2× gross, 25 % band. */
export function trendV1Sizing(intervalMs: number): SizingConfig {
  const bpd = DAY_MS / intervalMs;
  return {
    mode: 'volTarget',
    targetVol: 0.2,
    volLookbackBars: 60 * bpd,
    covarianceEveryBars: bpd,
    portfolioScaling: true,
    maxGrossLeverage: 2,
    rebalanceBand: 0.25,
  };
}

export interface TrendCandidate {
  readonly id: string;
  readonly intervalMs: number;
  readonly longOnly: boolean;
  readonly rules: readonly TrendRule[];
  readonly sizing: SizingConfig;
  readonly costs: CostConfig;
}

function ensemble1d(longOnly: boolean): TrendCandidate {
  return Object.freeze({
    id: `ens-1d-${longOnly ? 'LO' : 'LS'}`,
    intervalMs: DAY_MS,
    longOnly,
    rules: Object.freeze(TREND_V1_RULES.map((rule) => Object.freeze(rule.build(1)))),
    sizing: Object.freeze(trendV1Sizing(DAY_MS)),
    costs: Object.freeze({ ...DEFAULT_COSTS }),
  });
}

/** The frozen candidate: 6-rule daily ensemble, long/short (v1 H1). */
export const ENS_1D_LS: TrendCandidate = ensemble1d(false);
/** Its long-only sibling from the same v1 grid (robustness only). */
export const ENS_1D_LO: TrendCandidate = ensemble1d(true);

/** Universe U12 of the studies (chosen in 2026; survivorship bias documented). */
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

/**
 * First day of data of the studies and of the monthly monitor. The signals are stateful
 * (EMA seeds, Donchian position), so the bot builds its history from this same day: the
 * targets it computes are then the ones research computes for that day.
 */
export const HISTORY_ANCHOR_DAY = '2020-01-01';

/** SHA-256 of the canonical JSON of a candidate definition (first 16 hex chars). */
export function candidateFingerprint(candidate: TrendCandidate): string {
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
