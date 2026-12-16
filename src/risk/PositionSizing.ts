/**
 * Risk-based position sizing (pure math, no I/O).
 *
 * The size of a trade is decided by how much equity we are willing to lose if
 * the stop is hit, never by how much margin happens to be free:
 *
 *   lossPerNotional = stopDistanceFraction + roundTripFeeFraction + stopStressFraction
 *   targetNotional  = equity × perTradePct / lossPerNotional
 *
 * Leverage is only the tool that lets that notional fit in the available
 * balance: we pick the smallest integer leverage whose margin (plus the
 * round-trip fee reserve) fits, capped by `maxLeverage` and the exchange
 * bracket. When even the cap is not enough, the notional shrinks to fit.
 * The quantity is floored to the step size, rejected below min notional, and
 * the (stressed) stop must sit well inside the estimated liquidation price.
 */
export type PositionSide = 'LONG' | 'SHORT';

export interface PositionSizingInput {
  side: PositionSide;
  /** Account equity used for the risk budget (wallet + unrealized PnL). */
  equity: number;
  /** Balance that can be posted as initial margin right now. */
  availableBalance: number;
  /** Expected (worst visible) entry price. */
  entryPrice: number;
  /** Protective stop price. */
  stopPrice: number;
  /** Fraction of equity lost if the stop is hit, fees and stress included (0.005 = 0.5%). */
  perTradePct: number;
  /** Round-trip taker fees as a fraction of notional (14 bps = 0.0014). */
  roundTripFeeFraction: number;
  /** Extra adverse slippage assumed at the stop as a fraction of notional. */
  stopStressFraction: number;
  /** Configured leverage ceiling. */
  maxLeverage: number;
  /** Ceiling imposed by the exchange leverage bracket, when known. */
  exchangeMaxLeverage?: number;
  /** Use exactly this leverage (the notional shrinks to fit); still capped by the ceilings. */
  fixedLeverage?: number;
  stepSize: number;
  minNotional: number;
  minQty?: number;
  /** Largest notional the exchange bracket accepts at the chosen leverage. */
  maxNotional?: number;
  /** Largest quantity we may send (e.g. visible executable depth). */
  maxQuantity?: number;
  /** Maintenance margin rate plus liquidation fee rate used for the liquidation estimate. */
  maintenanceMarginRate?: number;
  /** Stop distance must be at most this fraction of the liquidation distance (default 0.5). */
  liquidationSafetyRatio?: number;
}

export type PositionSizingRejection =
  | 'INVALID_INPUT'
  | 'STOP_ON_WRONG_SIDE'
  | 'NO_AVAILABLE_BALANCE'
  | 'BELOW_MIN_QTY'
  | 'BELOW_MIN_NOTIONAL'
  | 'STOP_TOO_CLOSE_TO_LIQUIDATION';

export interface PositionSizingResult {
  valid: boolean;
  reason?: PositionSizingRejection;
  quantity: number;
  notional: number;
  leverage: number;
  marginRequired: number;
  /** Equity budget for this trade (equity × perTradePct). */
  riskBudget: number;
  /** Loss if the stop fills at the stressed price, fees included. */
  expectedLossAtStop: number;
  stopDistanceFraction: number;
  /** Notional the risk budget alone would allow, before balance/exchange caps. */
  targetNotional: number;
  /** True when the notional had to shrink below the target to fit margin or exchange caps. */
  cappedByMargin: boolean;
  liquidationPrice?: number;
}

const DEFAULT_LIQUIDATION_SAFETY_RATIO = 0.5;

const positive = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Floors a quantity to the exchange step without binary-float drift (0.3 → 0.299999…). */
export function floorToStep(quantity: number, stepSize: number): number {
  if (!positive(quantity) || !positive(stepSize)) return 0;
  const decimals = Math.max(0, Math.ceil(-Math.log10(stepSize) - 1e-9));
  const steps = Math.floor(quantity / stepSize + 1e-9);
  return Number((steps * stepSize).toFixed(Math.min(decimals, 12)));
}

/** Isolated-margin liquidation estimate (conservative: ignores the cumulative maintenance credit). */
export function estimateLiquidationPrice(
  side: PositionSide,
  entryPrice: number,
  leverage: number,
  maintenanceMarginRate: number,
): number {
  return side === 'LONG'
    ? (entryPrice * (1 - 1 / leverage)) / (1 - maintenanceMarginRate)
    : (entryPrice * (1 + 1 / leverage)) / (1 + maintenanceMarginRate);
}

export function sizePosition(input: PositionSizingInput): PositionSizingResult {
  const empty = (reason: PositionSizingRejection, extra: Partial<PositionSizingResult> = {}) => ({
    valid: false,
    reason,
    quantity: 0,
    notional: 0,
    leverage: 0,
    marginRequired: 0,
    riskBudget: 0,
    expectedLossAtStop: 0,
    stopDistanceFraction: 0,
    targetNotional: 0,
    cappedByMargin: false,
    ...extra,
  });
  if (
    !positive(input.equity) ||
    !Number.isFinite(input.availableBalance) ||
    !positive(input.entryPrice) ||
    !positive(input.stopPrice) ||
    !positive(input.perTradePct) ||
    input.perTradePct >= 1 ||
    !Number.isFinite(input.roundTripFeeFraction) ||
    input.roundTripFeeFraction < 0 ||
    !Number.isFinite(input.stopStressFraction) ||
    input.stopStressFraction < 0 ||
    !positive(input.maxLeverage) ||
    (input.exchangeMaxLeverage !== undefined && !positive(input.exchangeMaxLeverage)) ||
    (input.fixedLeverage !== undefined &&
      (!Number.isInteger(input.fixedLeverage) || input.fixedLeverage < 1)) ||
    !positive(input.stepSize) ||
    !Number.isFinite(input.minNotional) ||
    input.minNotional < 0 ||
    (input.maxNotional !== undefined && !positive(input.maxNotional)) ||
    (input.maxQuantity !== undefined && !(input.maxQuantity >= 0))
  )
    return empty('INVALID_INPUT');

  const sign = input.side === 'LONG' ? 1 : -1;
  const stopDistanceFraction = (sign * (input.entryPrice - input.stopPrice)) / input.entryPrice;
  if (!(stopDistanceFraction > 0)) return empty('STOP_ON_WRONG_SIDE');
  if (input.availableBalance <= 0) return empty('NO_AVAILABLE_BALANCE', { stopDistanceFraction });

  const riskBudget = input.equity * input.perTradePct;
  const lossPerNotional =
    stopDistanceFraction + input.roundTripFeeFraction + input.stopStressFraction;
  const targetNotional = riskBudget / lossPerNotional;
  const ceiling = Math.max(
    1,
    Math.floor(Math.min(input.maxLeverage, input.exchangeMaxLeverage ?? Infinity)),
  );
  // Margin plus the round-trip fee reserve must fit the available balance.
  const notionalCapacity = (leverage: number) =>
    input.availableBalance / (1 / leverage + input.roundTripFeeFraction);

  let leverage: number;
  if (input.fixedLeverage !== undefined) {
    leverage = Math.min(input.fixedLeverage, ceiling);
  } else {
    leverage = ceiling;
    for (let candidate = 1; candidate <= ceiling; candidate++) {
      if (notionalCapacity(candidate) >= targetNotional) {
        leverage = candidate;
        break;
      }
    }
  }
  const caps = [
    targetNotional,
    notionalCapacity(leverage),
    input.maxNotional ?? Infinity,
    (input.maxQuantity ?? Infinity) * input.entryPrice,
  ];
  const allowedNotional = Math.min(...caps);
  const quantity = floorToStep(allowedNotional / input.entryPrice, input.stepSize);
  const notional = quantity * input.entryPrice;
  const base = {
    leverage,
    riskBudget,
    stopDistanceFraction,
    targetNotional,
    cappedByMargin: allowedNotional < targetNotional,
  };
  if (quantity <= 0 || (input.minQty !== undefined && quantity < input.minQty))
    return empty('BELOW_MIN_QTY', base);
  if (notional < input.minNotional) return empty('BELOW_MIN_NOTIONAL', base);

  let liquidationPrice: number | undefined;
  if (input.maintenanceMarginRate !== undefined) {
    const rate = input.maintenanceMarginRate;
    if (!Number.isFinite(rate) || rate < 0 || rate >= 1 / leverage)
      return empty('STOP_TOO_CLOSE_TO_LIQUIDATION', base);
    liquidationPrice = estimateLiquidationPrice(input.side, input.entryPrice, leverage, rate);
    const liquidationDistance = (sign * (input.entryPrice - liquidationPrice)) / input.entryPrice;
    const stressedStopDistance = stopDistanceFraction + input.stopStressFraction;
    const ratio = input.liquidationSafetyRatio ?? DEFAULT_LIQUIDATION_SAFETY_RATIO;
    if (!(liquidationDistance > 0) || stressedStopDistance > liquidationDistance * ratio)
      return empty('STOP_TOO_CLOSE_TO_LIQUIDATION', { ...base, liquidationPrice });
  }

  return {
    valid: true,
    quantity,
    notional,
    leverage,
    marginRequired: notional / leverage,
    riskBudget,
    expectedLossAtStop: notional * lossPerNotional,
    stopDistanceFraction,
    targetNotional,
    cappedByMargin: base.cappedByMargin,
    ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
  };
}
