/**
 * Identity comparison of a position's average entry price across exchange reads.
 *
 * Binance reports the same average entry price with different rounding depending on
 * the source: the user-data stream `ACCOUNT_UPDATE.ep` carries 8 decimals
 * (`1467.04926776`) while REST `positionRisk.entryPrice` can carry more
 * (`1467.049267759`). Exact equality made a stream-recorded position look like a
 * different position to every REST re-read, so closes and stop placement refused to act
 * (testnet 2026-12, F7). Any real change of the position (a fill added or removed)
 * also changes the quantity, which the callers still compare exactly; the price
 * tolerance below is far below one tick for every USDT-M symbol.
 */
export const ENTRY_PRICE_RELATIVE_TOLERANCE = 1e-7;

export function sameEntryPrice(a: number | undefined, b: number | undefined): boolean {
  if (typeof a !== 'number' || typeof b !== 'number') return false;
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return false;
  return Math.abs(a - b) <= ENTRY_PRICE_RELATIVE_TOLERANCE * Math.max(a, b);
}
