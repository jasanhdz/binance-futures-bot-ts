/**
 * Trend-following v1 rule set and sizing (docs/research/reports/2026-12-trend-following-v1.md)
 * and the frozen candidate `ens-1d-LS`, shared by the v1 study and every later test of the
 * candidate so they run exactly the same definition.
 *
 * `candidateFingerprint` hashes the full definition (rules, interval, direction, sizing,
 * costs); a test pins it so any parameter change fails loudly.
 */
import { createHash } from 'node:crypto';
import { DAY_MS } from './bars';
import { type CostConfig, type SizingConfig, DEFAULT_COSTS } from './engine';
import type { TrendRule } from './strategies';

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
