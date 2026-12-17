/**
 * Gross-leverage cap, no-trade band and funding-time rounding shared by the research backtester and every daily
 * paper portfolio of the bot (moved verbatim from the trend candidate's sizing module, which
 * re-exports them). Pure.
 */

/** Scales every weight down so Σ|weight| ≤ `maxGrossLeverage` (in place). */
export function capGrossLeverage(
  result: Record<string, number>,
  symbols: readonly string[],
  maxGrossLeverage: number,
): void {
  let gross = 0;
  for (const symbol of symbols) gross += Math.abs(result[symbol]);
  if (gross > maxGrossLeverage) {
    const scale = maxGrossLeverage / gross;
    for (const symbol of symbols) result[symbol] *= scale;
  }
}

export interface RebalanceDecision {
  readonly flips: boolean;
  readonly enters: boolean;
  readonly exits: boolean;
  readonly resize: boolean;
  /** True when an order is due (any of the four). */
  readonly trade: boolean;
}

/**
 * No-trade band: entries, exits and flips always trade; an existing same-sign position is
 * resized only when |target − current| > band · |current| (notionals, signed).
 */
export function rebalanceDecision(
  current: number,
  target: number,
  band: number,
): RebalanceDecision {
  const flips = current !== 0 && target !== 0 && Math.sign(current) !== Math.sign(target);
  const enters = current === 0 && target !== 0;
  const exits = current !== 0 && target === 0;
  const resize =
    current !== 0 &&
    target !== 0 &&
    !flips &&
    Math.abs(target - current) > band * Math.abs(current);
  return { flips, enters, exits, resize, trade: flips || enters || exits || resize };
}

/** Archive/REST funding timestamps carry a few ms of jitter after the hour: round to the minute. */
export function roundFundingTime(timeMs: number): number {
  return Math.round(timeMs / 60_000) * 60_000;
}
