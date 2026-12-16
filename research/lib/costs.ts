/**
 * Trading cost model for research (all values in basis points of notional).
 *
 * Defaults are Binance USD-M VIP0 without BNB discount: taker 5 bps and maker 2 bps per
 * side. Spread is normally already inside the fill prices used by the path engine (taker
 * fills are priced at the aggressor side of public trades); `extraSlippageBps` adds impact
 * on top of that for every taker side. Funding is charged when a position is open across
 * a funding timestamp.
 */

export type Side = 'LONG' | 'SHORT';
export type Liquidity = 'TAKER' | 'MAKER';

export interface CostModel {
  readonly takerFeeBps: number;
  readonly makerFeeBps: number;
  /** Additional adverse slippage per taker side, beyond the aggressor-side trade price. */
  readonly extraSlippageBps: number;
}

export const DEFAULT_COST_MODEL: CostModel = Object.freeze({
  takerFeeBps: 5,
  makerFeeBps: 2,
  extraSlippageBps: 1,
});

export function sideSign(side: Side): 1 | -1 {
  return side === 'LONG' ? 1 : -1;
}

export function feeBps(model: CostModel, liquidity: Liquidity): number {
  return liquidity === 'TAKER' ? model.takerFeeBps : model.makerFeeBps;
}

export function slippageBps(model: CostModel, liquidity: Liquidity): number {
  return liquidity === 'TAKER' ? model.extraSlippageBps : 0;
}

/** Signed return in bps of entry price for a position on `side`. */
export function grossReturnBps(side: Side, entryPrice: number, exitPrice: number): number {
  return (sideSign(side) * (exitPrice - entryPrice) * 10_000) / entryPrice;
}

/** Fees + extra slippage for one round trip (bps of entry notional). */
export function roundTripCostBps(model: CostModel, entry: Liquidity, exit: Liquidity): number {
  return (
    feeBps(model, entry) +
    feeBps(model, exit) +
    slippageBps(model, entry) +
    slippageBps(model, exit)
  );
}

export interface FundingEvent {
  readonly timeMs: number;
  /** Funding rate as a fraction (0.0001 = 1 bp); longs pay when positive. */
  readonly rate: number;
}

/**
 * Funding paid (positive = cost) in bps for a position open over (entryMs, exitMs].
 * A position open exactly at the funding timestamp pays it; one closed before does not.
 */
export function fundingCostBps(
  side: Side,
  entryMs: number,
  exitMs: number,
  events: readonly FundingEvent[],
): number {
  let cost = 0;
  for (const event of events) {
    if (event.timeMs > entryMs && event.timeMs <= exitMs) {
      cost += sideSign(side) * event.rate * 10_000;
    }
  }
  return cost;
}

export interface TradeCostInput {
  readonly side: Side;
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly entryLiquidity: Liquidity;
  readonly exitLiquidity: Liquidity;
  readonly entryMs: number;
  readonly exitMs: number;
}

export interface TradeCostBreakdown {
  readonly grossBps: number;
  readonly feesBps: number;
  readonly slippageBps: number;
  readonly fundingBps: number;
  readonly netBps: number;
}

export function netTradeBps(
  model: CostModel,
  input: TradeCostInput,
  funding: readonly FundingEvent[] = [],
): TradeCostBreakdown {
  const grossBps = grossReturnBps(input.side, input.entryPrice, input.exitPrice);
  const feesBps = feeBps(model, input.entryLiquidity) + feeBps(model, input.exitLiquidity);
  const slip = slippageBps(model, input.entryLiquidity) + slippageBps(model, input.exitLiquidity);
  const fundingBps = fundingCostBps(input.side, input.entryMs, input.exitMs, funding);
  return {
    grossBps,
    feesBps,
    slippageBps: slip,
    fundingBps,
    netBps: grossBps - feesBps - slip - fundingBps,
  };
}

/** Flat round-trip cost scenarios used across reports (bps), as in docs/RESEARCH.md. */
export const COST_SENSITIVITY_BPS: readonly number[] = [0, 4, 7, 10, 14, 20, 30];
