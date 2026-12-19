/**
 * Purged, embargoed, anchored walk-forward of the H5 meta-labeling study: samples, the
 * standardizer, inner (training-only) cell selection, the probability → multiplier map
 * and the control transforms (shuffled labels, circularly shifted multipliers).
 */
import { seededRandom } from '../lib/stats';
import {
  type FeatureInput,
  type Label,
  LABEL_HORIZON,
  computeFeatures,
  computeLabel,
} from './features';
import { type Classifier, fitLogistic, fitStumps, logLoss } from './models';

/** Embargo in daily bars after a training label window (pre-registered, ≥ horizon). */
export const EMBARGO = 10;

export interface Sample {
  readonly t: number;
  readonly symbol: string;
  readonly side: number;
  readonly x: readonly number[];
  readonly label?: Label;
}

/** Every (symbol, t) with a base position for t in [fromT, toT], in (t, symbol) order. */
export function buildSamples(input: FeatureInput, fromT: number, toT: number): Sample[] {
  const samples: Sample[] = [];
  for (let t = fromT; t <= toT; t += 1) {
    for (const symbol of input.symbols) {
      const x = computeFeatures(input, t, symbol);
      if (!x) continue;
      const side = x[x.length - 1];
      samples.push({ t, symbol, side, x, label: computeLabel(input, t, symbol, side) });
    }
  }
  return samples;
}

/**
 * Training samples for a test fold whose first decision bar is t0: labelled samples whose
 * label window (t+1 … t+H) ends at least `embargo` bars before t0, i.e. t + H + E ≤ t0.
 * The first test label window starts at t0 + 1, so the gap is ≥ embargo + 1 bars.
 */
export function purgedTraining(
  samples: readonly Sample[],
  t0: number,
  horizon = LABEL_HORIZON,
  embargo = EMBARGO,
): Sample[] {
  return samples.filter((s) => s.label !== undefined && s.t + horizon + embargo <= t0);
}

export interface Standardizer {
  readonly mean: readonly number[];
  readonly sd: readonly number[];
  transform(x: readonly number[]): Float64Array;
}

/** z-score with training stats over present values; NaN → 0 (training mean); clip ±5. */
export function fitStandardizer(rows: readonly (readonly number[])[]): Standardizer {
  const f = rows[0]?.length ?? 0;
  const mean: number[] = [];
  const sd: number[] = [];
  for (let j = 0; j < f; j += 1) {
    let sum = 0;
    let count = 0;
    for (const row of rows) {
      if (Number.isFinite(row[j])) {
        sum += row[j];
        count += 1;
      }
    }
    const m = count > 0 ? sum / count : 0;
    let ss = 0;
    for (const row of rows) if (Number.isFinite(row[j])) ss += (row[j] - m) ** 2;
    const s = count > 1 ? Math.sqrt(ss / (count - 1)) : 0;
    mean.push(m);
    sd.push(s > 0 ? s : 1);
  }
  return {
    mean,
    sd,
    transform(x) {
      const out = new Float64Array(f);
      for (let j = 0; j < f; j += 1) {
        const z = Number.isFinite(x[j]) ? (x[j] - mean[j]) / sd[j] : 0;
        out[j] = Math.max(-5, Math.min(5, z));
      }
      return out;
    },
  };
}

export type ModelKind = 'logistic' | 'stumps';

export interface ModelSpec {
  readonly kind: ModelKind;
  /** λ for logistic, rounds for stumps (pre-registered). */
  readonly grid: readonly number[];
}

export const LOGISTIC_SPEC: ModelSpec = Object.freeze({ kind: 'logistic', grid: [1, 10, 100] });
export const STUMPS_SPEC: ModelSpec = Object.freeze({ kind: 'stumps', grid: [25, 100] });

export function fitCell(
  kind: ModelKind,
  cell: number,
  rows: readonly Float64Array[],
  labels: readonly number[],
): Classifier {
  return kind === 'logistic'
    ? fitLogistic(rows, labels, cell)
    : fitStumps(rows, labels, { rounds: cell, learningRate: 0.1 });
}

/** More regularized first: larger λ, fewer rounds (ties go to the first). */
function cellsByRegularization(spec: ModelSpec): number[] {
  return [...spec.grid].sort((a, b) => (spec.kind === 'logistic' ? b - a : a - b));
}

/**
 * Inner selection on the training set only: 4 consecutive time chunks; for k = 2, 3, 4
 * train on chunks < k (purged + embargoed before chunk k), validate on chunk k; lowest mean
 * log-loss wins (ties → more regularized).
 */
export function selectCell(
  spec: ModelSpec,
  train: readonly Sample[],
  labels: readonly number[],
): { cell: number; losses: number[] } {
  const cells = cellsByRegularization(spec);
  if (cells.length === 1) return { cell: cells[0], losses: [Number.NaN] };
  const times = [...new Set(train.map((s) => s.t))].sort((a, b) => a - b);
  const starts = [1, 2, 3].map((k) => times[Math.floor((k * times.length) / 4)]);
  const ends = [starts[1], starts[2], Number.POSITIVE_INFINITY];
  const losses = cells.map(() => 0);
  for (let k = 0; k < 3; k += 1) {
    const innerIdx: number[] = [];
    const validIdx: number[] = [];
    train.forEach((s, i) => {
      if (s.t + LABEL_HORIZON + EMBARGO <= starts[k]) innerIdx.push(i);
      else if (s.t >= starts[k] && s.t < ends[k]) validIdx.push(i);
    });
    const scaler = fitStandardizer(innerIdx.map((i) => train[i].x));
    const innerRows = innerIdx.map((i) => scaler.transform(train[i].x));
    const innerY = innerIdx.map((i) => labels[i]);
    const validRows = validIdx.map((i) => scaler.transform(train[i].x));
    const validY = validIdx.map((i) => labels[i]);
    cells.forEach((cell, c) => {
      const model = fitCell(spec.kind, cell, innerRows, innerY);
      losses[c] += logLoss(
        validRows.map((row) => model.predict(row)),
        validY,
      );
    });
  }
  let best = 0;
  for (let c = 1; c < cells.length; c += 1) if (losses[c] < losses[best] - 1e-12) best = c;
  return { cell: cells[best], losses: losses.map((l) => l / 3) };
}

/** Pre-registered map: training terciles of p → m ∈ {0, 0.5, 1}. */
export function multiplierFor(p: number, low: number, high: number): number {
  if (p < low) return 0;
  if (p < high) return 0.5;
  return 1;
}

export function tercileThresholds(p: readonly number[]): { low: number; high: number } {
  const sorted = [...p].sort((a, b) => a - b);
  const at = (q: number): number => {
    const pos = q * (sorted.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  return { low: at(1 / 3), high: at(2 / 3) };
}

export interface FoldResult {
  readonly t0: number;
  readonly t1: number;
  readonly trainSize: number;
  readonly trainPositiveRate: number;
  readonly lastTrainLabelEnd: number;
  readonly cell: number;
  readonly innerLosses: readonly number[];
  readonly thresholds: { low: number; high: number };
  readonly model: Classifier;
  readonly scaler: Standardizer;
}

export interface Prediction {
  readonly sample: Sample;
  readonly p: number;
  readonly m: number;
  readonly fold: number;
}

export interface WalkForwardResult {
  readonly folds: readonly FoldResult[];
  readonly predictions: readonly Prediction[];
  /** Multiplier per symbol and decision bar (1 where no model or no position). */
  readonly multipliers: Readonly<Record<string, Float64Array>>;
}

/** Fisher–Yates permutation of `values` with a seeded generator. */
export function shuffled<T>(values: readonly T[], seed: number): T[] {
  const random = seededRandom(seed);
  const out = [...values];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Anchored walk-forward: for each fold [foldStarts[k], foldStarts[k+1]) (the last ends at
 * `endT` inclusive) fit on the purged training set, pick the cell inside it, and set the
 * multipliers of the fold's samples. `shuffleSeed` permutes the training labels of every
 * fold (shuffled-label control).
 */
export function walkForward(
  spec: ModelSpec,
  samples: readonly Sample[],
  symbols: readonly string[],
  barCount: number,
  foldStarts: readonly number[],
  endT: number,
  options: { shuffleSeed?: number } = {},
): WalkForwardResult {
  const multipliers: Record<string, Float64Array> = {};
  for (const symbol of symbols) multipliers[symbol] = new Float64Array(barCount).fill(1);
  const folds: FoldResult[] = [];
  const predictions: Prediction[] = [];
  foldStarts.forEach((t0, k) => {
    const t1 = k + 1 < foldStarts.length ? foldStarts[k + 1] : endT + 1;
    const train = purgedTraining(samples, t0);
    let labels = train.map((s) => s.label!.y as number);
    if (options.shuffleSeed !== undefined)
      labels = shuffled(labels, options.shuffleSeed * 1009 + k);
    const { cell, losses } = selectCell(spec, train, labels);
    const scaler = fitStandardizer(train.map((s) => s.x));
    const rows = train.map((s) => scaler.transform(s.x));
    const model = fitCell(spec.kind, cell, rows, labels);
    const thresholds = tercileThresholds(rows.map((row) => model.predict(row)));
    for (const sample of samples) {
      if (sample.t < t0 || sample.t >= t1) continue;
      const p = model.predict(scaler.transform(sample.x));
      const m = multiplierFor(p, thresholds.low, thresholds.high);
      multipliers[sample.symbol][sample.t] = m;
      predictions.push({ sample, p, m, fold: k });
    }
    folds.push({
      t0,
      t1,
      trainSize: train.length,
      trainPositiveRate: labels.reduce((a, b) => a + b, 0) / Math.max(1, labels.length),
      lastTrainLabelEnd: train.reduce((max, s) => Math.max(max, s.label!.windowEnd), -1),
      cell,
      innerLosses: losses,
      thresholds,
      model,
      scaler,
    });
  });
  return { folds, predictions, multipliers };
}

/**
 * Random-multiplier control: each symbol's multiplier series over [from, to] shifted
 * circularly by a seeded offset in [minShift, len − minShift]; keeps the frequency,
 * persistence and turnover of the multipliers and breaks their timing.
 */
export function shiftedMultipliers(
  multipliers: Readonly<Record<string, Float64Array>>,
  symbols: readonly string[],
  from: number,
  to: number,
  seed: number,
  minShift = 30,
): Record<string, Float64Array> {
  const random = seededRandom(seed);
  const len = to - from + 1;
  const out: Record<string, Float64Array> = {};
  for (const symbol of symbols) {
    const source = multipliers[symbol];
    const target = Float64Array.from(source);
    const shift = minShift + Math.floor(random() * Math.max(1, len - 2 * minShift + 1));
    for (let i = 0; i < len; i += 1) target[from + ((i + shift) % len)] = source[from + i];
    out[symbol] = target;
  }
  return out;
}
