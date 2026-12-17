/**
 * Vol-target sizing, gross-leverage cap and no-trade band of the frozen trend candidate.
 * Used by the research backtester (`research/backtest/engine.ts`) and by the bot's paper
 * portfolio, so the arithmetic (and its floating-point order) is shared, not copied.
 */
import { DAY_MS } from '../../portfolio/domain/DailyBars';
import type { SizingConfig } from './TrendEnsembleDefinition';

export const HARD_MAX_GROSS_LEVERAGE = 3;

/** Bars per year for an interval (crypto trades 365 days a year). */
export function barsPerYear(intervalMs: number): number {
  return (365 * DAY_MS) / intervalMs;
}

/** Annualized trailing volatility and covariance of the eligible symbols at bar t. */
export interface RiskEstimate {
  readonly vol: Record<string, number>;
  readonly cov: Record<string, Record<string, number>>;
}

/**
 * Trailing covariance (annualized) over `lookback` simple returns ending at bar t, for the
 * symbols listed at least `lookback` bars before t (`t − lookback ≥ firstIndex`).
 * `returns[symbol][k]` = close[k] / close[k−1] − 1 on the panel grid.
 */
export function estimateRisk(
  symbols: readonly string[],
  returns: Readonly<Record<string, ArrayLike<number>>>,
  firstIndex: Readonly<Record<string, number>>,
  t: number,
  lookback: number,
  perYear: number,
): RiskEstimate {
  const eligible = symbols.filter((symbol) => t - lookback >= firstIndex[symbol]);
  const means: Record<string, number> = {};
  for (const symbol of eligible) {
    const r = returns[symbol];
    let sum = 0;
    for (let k = t - lookback + 1; k <= t; k += 1) sum += r[k];
    means[symbol] = sum / lookback;
  }
  const vol: Record<string, number> = {};
  const cov: Record<string, Record<string, number>> = {};
  for (let a = 0; a < eligible.length; a += 1) {
    const sa = eligible[a];
    cov[sa] = cov[sa] ?? {};
    for (let b = a; b < eligible.length; b += 1) {
      const sb = eligible[b];
      const ra = returns[sa];
      const rb = returns[sb];
      let sum = 0;
      for (let k = t - lookback + 1; k <= t; k += 1) {
        sum += (ra[k] - means[sa]) * (rb[k] - means[sb]);
      }
      const value = (sum / (lookback - 1)) * perYear;
      cov[sa][sb] = value;
      cov[sb] = cov[sb] ?? {};
      cov[sb][sa] = value;
    }
    vol[sa] = Math.sqrt(cov[sa][sa]);
  }
  return { vol, cov };
}

/**
 * Vol-target weights (notional / equity) from raw signals: weight_i = clamp(signal_i) ·
 * targetVol / σ_i / N over the N eligible symbols, then scaled so the portfolio's trailing
 * volatility equals `targetVol` (when `portfolioScaling`). Writes into `result`, which must
 * hold 0 for every symbol. The gross cap is applied separately (`capGrossLeverage`).
 */
export function applyVolTarget(
  result: Record<string, number>,
  raw: Readonly<Record<string, number>>,
  risk: RiskEstimate,
  sizing: Pick<SizingConfig, 'targetVol' | 'portfolioScaling'>,
): void {
  const eligible = Object.keys(risk.vol).filter((symbol) => risk.vol[symbol] > 0);
  const count = eligible.length;
  if (count === 0) return;
  for (const symbol of eligible) {
    const value = raw[symbol];
    if (!Number.isFinite(value) || value === 0) continue;
    const signal = Math.max(-1, Math.min(1, value));
    result[symbol] = (signal * sizing.targetVol) / risk.vol[symbol] / count;
  }
  if (sizing.portfolioScaling) {
    const active = eligible.filter((symbol) => result[symbol] !== 0);
    let variance = 0;
    for (const a of active) {
      for (const b of active) variance += result[a] * result[b] * risk.cov[a][b];
    }
    if (variance > 0) {
      const scale = sizing.targetVol / Math.sqrt(variance);
      for (const symbol of active) result[symbol] *= scale;
    }
  }
}

// The gross cap, no-trade band and funding-time rounding are shared with every daily paper portfolio.
export {
  type RebalanceDecision,
  capGrossLeverage,
  rebalanceDecision,
  roundFundingTime,
} from '../../portfolio/domain/Rebalance';
