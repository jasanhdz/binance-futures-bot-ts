/**
 * Decimal strings for Binance order parameters.
 *
 * `String(0.1 + 0.2)` is "0.30000000000000004" and `String(1e-7)` is "1e-7";
 * Binance rejects both (-1111 precision / malformed). Every quantity and price
 * sent to the exchange goes through these helpers: the result is a plain
 * decimal string (never exponent notation) with exactly the number of decimals
 * implied by the symbol's step or tick size.
 */

import { stepDecimals, stepUnits } from '../shared/stepMath';

export { stepDecimals };

/** Number.prototype.toFixed switches to exponent notation at 1e21. */
const MAX_PLAIN = 1e21;

function checkValue(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`INVALID_${label}:${value}`);
  if (value >= MAX_PLAIN) throw new Error(`${label}_TOO_LARGE:${value}`);
}

/**
 * Quantity rounded DOWN to the step (never sends more than was sized), formatted
 * with the step's decimals. Float artifacts are snapped with a relative tolerance
 * (`shared/stepMath`), so 0.30000000000000004 / 0.29999999999999993 with step 0.1 → "0.3"
 * and 16835.795 with step 0.001 stays "16835.795" (an absolute 1e-9 did not).
 */
export function formatQuantity(quantity: number, stepSize: number | string): string {
  checkValue(quantity, 'QUANTITY');
  const step = Number(stepSize);
  const decimals = stepDecimals(stepSize);
  const units = stepUnits(quantity, step, 'floor');
  return (units * step).toFixed(decimals);
}

/** Price rounded to the NEAREST tick, formatted with the tick's decimals. */
export function formatPrice(price: number, tickSize: number | string): string {
  checkValue(price, 'PRICE');
  const tick = Number(tickSize);
  const decimals = stepDecimals(tickSize);
  const units = stepUnits(price, tick, 'nearest');
  return (units * tick).toFixed(decimals);
}

/**
 * Plain decimal without exponent when no step is known (fallback only): at most
 * `maxDecimals` decimals, trailing zeros trimmed. 1e-7 → "0.0000001".
 */
export function formatDecimal(value: number, maxDecimals = 12): string {
  checkValue(value, 'VALUE');
  const fixed = value.toFixed(maxDecimals);
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}
