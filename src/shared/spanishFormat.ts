/**
 * Number formatting for every human-facing (Telegram, reports) text: es-ES convention,
 * comma decimals and dot thousands (`10.000,00`), always grouped (Intl's es-ES skips the
 * separator for 4-digit numbers, which would make `1000,00` and `10.000,00` look
 * inconsistent). Non-finite values render as `n/d`. Machine-readable logs never use these.
 */

export const NOT_AVAILABLE = 'n/d';

/** `12345.678` → `12.345,68`. */
export function esNumber(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return NOT_AVAILABLE;
  const fixed = Math.abs(value).toFixed(digits);
  const [integer, decimals] = fixed.split('.');
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const negative = value < 0 && Number(fixed) !== 0;
  return `${negative ? '-' : ''}${grouped}${decimals === undefined ? '' : `,${decimals}`}`;
}

/** Explicit sign: `+1,00` / `-1,00` (zero as `+0,00`). */
export function esSigned(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return NOT_AVAILABLE;
  const text = esNumber(value, digits);
  return text.startsWith('-') ? text : `+${text}`;
}

/** Fraction as percentage: `0.0123` → `1,23 %`. */
export function esPct(fraction: number, digits = 2): string {
  return Number.isFinite(fraction) ? `${esNumber(fraction * 100, digits)} %` : NOT_AVAILABLE;
}

/** Fraction as signed percentage: `0.0123` → `+1,23 %`. */
export function esSignedPct(fraction: number, digits = 2): string {
  return Number.isFinite(fraction) ? `${esSigned(fraction * 100, digits)} %` : NOT_AVAILABLE;
}

/** `10000` → `10.000,00 USDT`. */
export function esUsdt(value: number, digits = 2): string {
  return Number.isFinite(value) ? `${esNumber(value, digits)} USDT` : NOT_AVAILABLE;
}

/** Exposure multiple: `1` → `1,00×`. */
export function esTimes(value: number, digits = 2): string {
  return Number.isFinite(value) ? `${esNumber(value, digits)}×` : NOT_AVAILABLE;
}

/** Signed exposure multiple: `-0.2` → `-0,20×`. */
export function esSignedTimes(value: number, digits = 2): string {
  return Number.isFinite(value) ? `${esSigned(value, digits)}×` : NOT_AVAILABLE;
}

/** Funding in USDT from the book's sign (positive = paid): `1,23 USDT pagado` / `cobrado`. */
export function esFunding(paid: number): string {
  if (!Number.isFinite(paid)) return NOT_AVAILABLE;
  if (Math.abs(paid) < 0.005) return '0,00 USDT';
  return `${esUsdt(Math.abs(paid))} ${paid > 0 ? 'pagado' : 'cobrado'}`;
}

/** Duration in Spanish: `45 s`, `12 min`, `3,5 h`, `2,0 días`. */
export function esDuration(ms: number): string {
  if (!Number.isFinite(ms)) return NOT_AVAILABLE;
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7_200) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `${esNumber(seconds / 3_600, 1)} h`;
  return `${esNumber(seconds / 86_400, 1)} días`;
}
