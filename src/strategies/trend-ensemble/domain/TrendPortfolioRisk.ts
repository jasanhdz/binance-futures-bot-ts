/**
 * Portfolio-level risk arithmetic of the trend-ensemble LIVE book (pure).
 *
 * Equity of the book = allocated capital + (account equity − account equity when the book
 * started). The account must be dedicated to the book (docs/RISK_POLICY.md): fees, funding,
 * slippage and emergency-stop fills are then all inside the account equity, with nothing to
 * attribute by hand. Notionals are sized on the fixed allocated capital (no compounding).
 */

export interface PortfolioRiskLimits {
  /** Drawdown from the peak (fraction) that flattens and halts the book. */
  readonly maxDrawdownPct: number;
  /** Loss since the UTC day start (fraction of that day's starting equity) that blocks increases. */
  readonly dailyLossStopPct: number;
}

export interface PortfolioRiskView {
  readonly equity: number;
  readonly peakEquity: number;
  readonly drawdown: number;
  readonly dayStartEquity: number;
  readonly dailyReturn: number;
  /** Drawdown ≥ limit: flatten everything and halt until `risk:reset`. */
  readonly killSwitch: boolean;
  /** Daily loss ≥ limit: no position increases until the next UTC day. */
  readonly dailyLossStop: boolean;
}

export function bookEquity(
  capitalUsdt: number,
  baselineAccountEquity: number,
  accountEquity: number,
): number {
  return capitalUsdt + (accountEquity - baselineAccountEquity);
}

export function evaluatePortfolioRisk(input: {
  equity: number;
  peakEquity: number;
  dayStartEquity: number;
  limits: PortfolioRiskLimits;
}): PortfolioRiskView {
  const peakEquity = Math.max(input.peakEquity, input.equity);
  const drawdown = peakEquity > 0 ? 1 - input.equity / peakEquity : 1;
  const dailyReturn = input.dayStartEquity > 0 ? input.equity / input.dayStartEquity - 1 : 0;
  return {
    equity: input.equity,
    peakEquity,
    drawdown,
    dayStartEquity: input.dayStartEquity,
    dailyReturn,
    killSwitch: !(input.equity > 0) || drawdown >= input.limits.maxDrawdownPct,
    dailyLossStop: -dailyReturn >= input.limits.dailyLossStopPct,
  };
}

/**
 * Initial margin the opening legs need at `leverage` (isolated: notional / leverage),
 * plus a buffer for fees and adverse fills, against the available balance.
 */
export function marginSufficient(input: {
  openingNotional: number;
  leverage: number;
  availableBalance: number;
  bufferPct?: number;
}): { required: number; sufficient: boolean } {
  const required = (input.openingNotional / input.leverage) * (1 + (input.bufferPct ?? 0.05));
  return { required, sufficient: required <= input.availableBalance };
}

/** |mark − liquidation| / mark; null when there is no liquidation price. */
export function liquidationDistance(
  markPrice: number,
  liquidationPrice: number | null,
): number | null {
  if (liquidationPrice === null || !(liquidationPrice > 0) || !(markPrice > 0)) return null;
  return Math.abs(markPrice - liquidationPrice) / markPrice;
}

/** Sample standard deviation of the last `lookback` simple daily returns (null if too short). */
export function dailyVolatility(closes: readonly number[], lookback = 60): number | null {
  const valid = closes.filter((c) => Number.isFinite(c) && c > 0);
  if (valid.length < lookback + 1) return null;
  const tail = valid.slice(-(lookback + 1));
  const returns: number[] = [];
  for (let i = 1; i < tail.length; i += 1) returns.push(tail[i] / tail[i - 1] - 1);
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance);
}

/**
 * Trigger of the catastrophic stop: `multiple` daily vols away from the mark, on the losing
 * side (below for a long, above for a short). Distance capped at 90 % so a long's trigger
 * stays positive. Null when the inputs are unusable.
 */
export function emergencyStopTrigger(input: {
  quantity: number;
  markPrice: number;
  dailyVol: number | null;
  multiple: number;
}): number | null {
  const { quantity, markPrice, dailyVol, multiple } = input;
  if (quantity === 0 || !(markPrice > 0) || !(multiple > 0) || dailyVol === null || !(dailyVol > 0))
    return null;
  const distance = Math.min(0.9, multiple * dailyVol);
  return quantity > 0 ? markPrice * (1 - distance) : markPrice * (1 + distance);
}
