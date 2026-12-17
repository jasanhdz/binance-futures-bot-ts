/**
 * Deterministic on-grid prices/quantities for property tests of tick/step rounding
 * (testnet N2: 45700.2 / 0.1 = 457001.99999999994). Test-only.
 */
export const GRID_STEPS = [
  '1',
  '0.5',
  '0.25',
  '0.1',
  '0.05',
  '0.01',
  '0.005',
  '0.001',
  '0.0001',
  '0.00001',
  '0.000001',
  '0.0000001',
] as const;

/** `count` exact multiples of `step` (1 to ~`maxUnits` units, log-uniform) as decimal numbers. */
export function onGridValues(step: string, count = 4_000, maxUnits = 5e9): number[] {
  const decimals = (step.split('.')[1] ?? '').length;
  let seed = (0x9e3779b9 ^ decimals) >>> 0;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const stepScaled = BigInt(Math.round(Number(step) * 10 ** decimals));
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const units = Math.max(1, Math.floor(Math.exp(next() * Math.log(maxUnits))));
    const text = (BigInt(units) * stepScaled).toString().padStart(decimals + 1, '0');
    out.push(Number(decimals ? `${text.slice(0, -decimals)}.${text.slice(-decimals)}` : text));
  }
  return out;
}
