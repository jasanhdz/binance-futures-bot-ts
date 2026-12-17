/**
 * Decimal-safe tick/step arithmetic.
 *
 * `value / step` is not exact in binary floating point: 45700.2 / 0.1 is
 * 457001.99999999994, so `Math.floor` puts a price that IS on the tick one tick below
 * itself (testnet N2: the supervision did not recognise its own SHORT stop). An absolute
 * epsilon does not fix it: at ~4.6e5 ticks one float ulp is already ~6e-11, far above
 * 1e-12, and at 1e8 units it exceeds 1e-9.
 *
 * The unit count is therefore snapped to the nearest integer when it is within a
 * RELATIVE tolerance (1e-12 of the unit count, never below 1e-9 units) — orders of
 * magnitude above the float error of one division (~3e-16 relative) and far below any
 * meaningful fraction of a tick — and only then floored/ceiled. The result is formatted
 * with the step's own decimals (as `exchange/format.ts` does for the wire).
 */

export type StepRounding = 'floor' | 'ceil' | 'nearest';

const SNAP_RELATIVE = 1e-12;
const SNAP_ABSOLUTE = 1e-9;

const DECIMAL = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

/** Decimals implied by a step/tick size: "0.00100000" → 3, 1e-7 → 7, "1" → 0, 0.5 → 1. */
export function stepDecimals(step: number | string): number {
  const text = String(step).trim();
  const match = DECIMAL.exec(text);
  if (!match || !(Number(text) > 0)) throw new Error(`INVALID_STEP:${text}`);
  const fraction = (match[2] ?? '').replace(/0+$/, '');
  const exponent = Number(match[3] ?? 0);
  return Math.max(0, fraction.length - exponent);
}

/** Rounds a raw (already divided) unit count, snapping float artifacts to the integer. */
export function snapUnits(raw: number, mode: StepRounding): number {
  if (!Number.isFinite(raw)) return Number.NaN;
  const nearest = Math.round(raw);
  if (Math.abs(raw - nearest) <= Math.max(SNAP_ABSOLUTE, Math.abs(raw) * SNAP_RELATIVE))
    return nearest;
  return mode === 'floor' ? Math.floor(raw) : mode === 'ceil' ? Math.ceil(raw) : nearest;
}

/** Integer number of steps in `value`, rounded in `mode` (decimal-safe). */
export function stepUnits(value: number, step: number | string, mode: StepRounding): number {
  const size = Number(step);
  if (!Number.isFinite(size) || size <= 0) throw new Error(`INVALID_STEP:${String(step)}`);
  return snapUnits(value / size, mode);
}

/** `value` moved onto the step grid in `mode`, as the exact decimal the venue expects. */
export function roundToStep(value: number, step: number | string, mode: StepRounding): number {
  const units = stepUnits(value, step, mode);
  return Number((units * Number(step)).toFixed(stepDecimals(step)));
}
