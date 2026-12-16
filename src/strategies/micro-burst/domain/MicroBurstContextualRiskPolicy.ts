/**
 * Risk policy frozen into every micro-burst trade (and its digest).
 * Built from the YAML `risk:` section; see `risk/PositionSizing.ts` for the math.
 *
 * - `perTradePct`: equity lost if the stop is hit (fees and stop stress included).
 * - `maxLeverage`: ceiling only; the sizing picks the smallest leverage that fits.
 * - `maxConsecutiveNetLosses`: same-day net losses that latch the halt.
 */
export interface MicroBurstContextualRiskPolicy {
  sizingMode: 'RISK_PER_TRADE';
  perTradePct: number;
  maxLeverage: number;
  maxConsecutiveNetLosses: number;
  /**
   * How a latched loss halt is cleared. 'OPERATOR' = explicit `npm run risk:reset` or
   * Telegram /reset_risk. 'SIGNED_OPERATOR' is accepted only so policies persisted by
   * older builds keep validating.
   */
  resetMode: 'OPERATOR' | 'SIGNED_OPERATOR';
  /** Round-trip fee reserve in bps of notional; must cover the actual taker fees. */
  feeReserveBps: number;
  /** Extra adverse slippage assumed at the stop, in bps of notional. */
  stopStressBps: number;
}

/** Micro sizes by risk, not by a margin fraction: the intent always carries 1 (whole budget). */
export const MICRO_RISK_SIZED_POSITION_FRACTION = 1;

export function validMicroBurstContextualRiskPolicy(
  value: unknown,
): value is MicroBurstContextualRiskPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const risk = value as MicroBurstContextualRiskPolicy;
  return (
    Object.keys(risk).length === 7 &&
    risk.sizingMode === 'RISK_PER_TRADE' &&
    Number.isFinite(risk.perTradePct) &&
    risk.perTradePct > 0 &&
    risk.perTradePct <= 0.05 &&
    Number.isInteger(risk.maxLeverage) &&
    risk.maxLeverage >= 1 &&
    risk.maxLeverage <= 125 &&
    Number.isInteger(risk.maxConsecutiveNetLosses) &&
    risk.maxConsecutiveNetLosses >= 1 &&
    (risk.resetMode === 'OPERATOR' || risk.resetMode === 'SIGNED_OPERATOR') &&
    Number.isFinite(risk.feeReserveBps) &&
    risk.feeReserveBps > 0 &&
    Number.isFinite(risk.stopStressBps) &&
    risk.stopStressBps >= 0
  );
}

/** Leverage/fraction carried by a micro execution intent must stay inside the frozen policy. */
export function microBurstIntentWithinRiskPolicy(
  intent: { leverage: number; positionFraction: number },
  risk: MicroBurstContextualRiskPolicy,
): boolean {
  return (
    Number.isInteger(intent.leverage) &&
    intent.leverage >= 1 &&
    intent.leverage <= risk.maxLeverage &&
    intent.positionFraction === MICRO_RISK_SIZED_POSITION_FRACTION
  );
}
