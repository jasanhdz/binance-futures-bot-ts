/**
 * Cost model of the daily portfolio studies and paper books (taker fee, slippage and funding),
 * shared by every frozen candidate. Moved verbatim from the trend candidate's definition,
 * which re-exports it.
 */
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
