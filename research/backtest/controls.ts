/**
 * Built-in controls for candle backtests.
 *
 * - RANDOM: per symbol, the strategy's own signal path is cut into runs of constant
 *   value (positions and flat periods); the runs are shuffled in time and the sign of each
 *   non-zero run is drawn at random (kept positive for long-only strategies). Exposure,
 *   number of position changes and the holding-time distribution are preserved; the
 *   timing (and, for long/short, the direction) is destroyed.
 * - SIGN_FLIP: the strategy's signals multiplied by −1.
 * - Buy-and-hold BTC, equal-weight buy-and-hold of the universe and cash are built from
 *   `buyAndHold` in strategies.ts (cash = no positions, a flat equity curve).
 */
import { seededRandom } from '../lib/stats';
import { matrixStrategy } from './strategies';
import type { Strategy } from './engine';

/** Splits `values[from..]` into runs of equal value. */
export function signalRuns(
  values: Float64Array,
  from: number,
): { value: number; length: number }[] {
  const runs: { value: number; length: number }[] = [];
  for (let t = from; t < values.length; t += 1) {
    const value = Number.isFinite(values[t]) ? values[t] : 0;
    const last = runs[runs.length - 1];
    if (last && last.value === value) last.length += 1;
    else runs.push({ value, length: 1 });
  }
  return runs;
}

/**
 * Random control matrix with the same run structure as `signals` (see module doc).
 * `firstIndex[symbol]` marks where the symbol's evaluated signals start (before it the
 * symbol is flat in both the strategy and the control).
 */
export function randomizedSignals(
  signals: Readonly<Record<string, Float64Array>>,
  firstIndex: Readonly<Record<string, number>>,
  seed: number,
  longOnly: boolean,
): Record<string, Float64Array> {
  const random = seededRandom(seed);
  const out: Record<string, Float64Array> = {};
  for (const symbol of Object.keys(signals).sort()) {
    const values = signals[symbol];
    const from = Math.min(values.length, Math.max(0, firstIndex[symbol] ?? 0));
    const runs = signalRuns(values, from);
    for (let i = runs.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [runs[i], runs[j]] = [runs[j], runs[i]];
    }
    const result = new Float64Array(values.length);
    let t = from;
    for (const run of runs) {
      const sign = longOnly || run.value === 0 ? 1 : random() < 0.5 ? -1 : 1;
      const value = longOnly ? Math.abs(run.value) : sign * run.value;
      result.fill(value, t, t + run.length);
      t += run.length;
    }
    out[symbol] = result;
  }
  return out;
}

export function randomControlStrategy(
  name: string,
  signals: Readonly<Record<string, Float64Array>>,
  firstIndex: Readonly<Record<string, number>>,
  seed: number,
  longOnly: boolean,
): Strategy {
  return matrixStrategy(
    `${name}#random-${seed}`,
    randomizedSignals(signals, firstIndex, seed, longOnly),
  );
}

export function signFlipStrategy(
  name: string,
  signals: Readonly<Record<string, Float64Array>>,
): Strategy {
  const flipped: Record<string, Float64Array> = {};
  for (const [symbol, values] of Object.entries(signals)) {
    flipped[symbol] = values.map((value) => (Number.isFinite(value) ? -value : 0));
  }
  return matrixStrategy(`${name}#flip`, flipped);
}

/** First bar where the strategy produced a non-zero signal (control runs start there). */
export function firstActiveIndex(
  signals: Readonly<Record<string, Float64Array>>,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [symbol, values] of Object.entries(signals)) {
    let index = values.length;
    for (let t = 0; t < values.length; t += 1) {
      if (Number.isFinite(values[t]) && values[t] !== 0) {
        index = t;
        break;
      }
    }
    result[symbol] = index;
  }
  return result;
}

/** Share of control values strictly below `value` (ties count half). */
export function percentileRank(value: number, controls: readonly number[]): number {
  const finite = controls.filter((x) => Number.isFinite(x));
  if (finite.length === 0 || !Number.isFinite(value)) return Number.NaN;
  let below = 0;
  for (const x of finite) {
    if (x < value) below += 1;
    else if (x === value) below += 0.5;
  }
  return below / finite.length;
}
