/**
 * Small, dependency-free statistics for edge research.
 *
 * Everything is deterministic: resampling uses a seeded PRNG so a report can be
 * reproduced bit-for-bit from the same inputs and seed.
 */

/** Deterministic PRNG (mulberry32). Returns floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

export function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return quantileSorted(sorted, q);
}

/** Linear-interpolated quantile (type 7) of an already sorted array. */
export function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const position = (sorted.length - 1) * Math.min(1, Math.max(0, q));
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
}

export function median(values: readonly number[]): number {
  return quantile(values, 0.5);
}

export function standardDeviation(values: readonly number[]): number {
  if (values.length < 2) return Number.NaN;
  const average = mean(values);
  let sum = 0;
  for (const value of values) sum += (value - average) ** 2;
  return Math.sqrt(sum / (values.length - 1));
}

/** Sum of gains divided by the absolute sum of losses; Infinity when there are no losses. */
export function profitFactor(values: readonly number[]): number {
  let gains = 0;
  let losses = 0;
  for (const value of values) {
    if (value > 0) gains += value;
    else losses -= value;
  }
  if (losses === 0) return gains > 0 ? Number.POSITIVE_INFINITY : Number.NaN;
  return gains / losses;
}

export function winRate(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  return values.filter((value) => value > 0).length / values.length;
}

/** Observations tagged with the block (normally the UTC day) they belong to. */
export interface BlockedValue {
  readonly block: string;
  readonly value: number;
}

export interface ConfidenceInterval {
  readonly estimate: number;
  readonly low: number;
  readonly high: number;
  readonly blocks: number;
  readonly n: number;
}

export interface BootstrapOptions {
  readonly iterations?: number;
  readonly confidence?: number;
  readonly seed?: number;
  /** Statistic over the pooled resample; defaults to the mean. */
  readonly statistic?: (values: readonly number[]) => number;
}

function groupByBlock(values: readonly BlockedValue[]): number[][] {
  const groups = new Map<string, number[]>();
  for (const { block, value } of values) {
    const group = groups.get(block);
    if (group) group.push(value);
    else groups.set(block, [value]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => group);
}

/**
 * Block bootstrap: resample whole blocks (days) with replacement and recompute the
 * statistic over the pooled observations. Keeps the within-day correlation of signals,
 * which an i.i.d. bootstrap would ignore and turn into an over-narrow interval.
 */
export function blockBootstrapCi(
  values: readonly BlockedValue[],
  options: BootstrapOptions = {},
): ConfidenceInterval {
  const statistic = options.statistic ?? mean;
  const iterations = options.iterations ?? 2000;
  const confidence = options.confidence ?? 0.95;
  const random = seededRandom(options.seed ?? 1);
  const groups = groupByBlock(values);
  const all = values.map((entry) => entry.value);
  const estimate = statistic(all);
  if (groups.length < 2) {
    return { estimate, low: Number.NaN, high: Number.NaN, blocks: groups.length, n: all.length };
  }
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const pooled: number[] = [];
    for (let draw = 0; draw < groups.length; draw += 1) {
      const group = groups[Math.floor(random() * groups.length)];
      for (const value of group) pooled.push(value);
    }
    const value = statistic(pooled);
    if (Number.isFinite(value)) samples.push(value);
  }
  samples.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  return {
    estimate,
    low: quantileSorted(samples, alpha),
    high: quantileSorted(samples, 1 - alpha),
    blocks: groups.length,
    n: all.length,
  };
}

/**
 * Two-sample block bootstrap of `mean(a) - mean(b)` where the samples are resampled
 * independently (unpaired controls such as random-time baselines).
 */
export function blockBootstrapDifferenceCi(
  a: readonly BlockedValue[],
  b: readonly BlockedValue[],
  options: Omit<BootstrapOptions, 'statistic'> = {},
): ConfidenceInterval {
  const iterations = options.iterations ?? 2000;
  const confidence = options.confidence ?? 0.95;
  const random = seededRandom(options.seed ?? 1);
  const groupsA = groupByBlock(a);
  const groupsB = groupByBlock(b);
  const estimate = mean(a.map((x) => x.value)) - mean(b.map((x) => x.value));
  if (groupsA.length < 2 || groupsB.length < 2) {
    return { estimate, low: Number.NaN, high: Number.NaN, blocks: groupsA.length, n: a.length };
  }
  const resampleMean = (groups: number[][]): number => {
    let sum = 0;
    let count = 0;
    for (let draw = 0; draw < groups.length; draw += 1) {
      const group = groups[Math.floor(random() * groups.length)];
      for (const value of group) {
        sum += value;
        count += 1;
      }
    }
    return count === 0 ? Number.NaN : sum / count;
  };
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const value = resampleMean(groupsA) - resampleMean(groupsB);
    if (Number.isFinite(value)) samples.push(value);
  }
  samples.sort((x, y) => x - y);
  const alpha = (1 - confidence) / 2;
  return {
    estimate,
    low: quantileSorted(samples, alpha),
    high: quantileSorted(samples, 1 - alpha),
    blocks: groupsA.length,
    n: a.length,
  };
}

export interface ReturnSummary {
  readonly n: number;
  readonly days: number;
  readonly mean: number;
  readonly median: number;
  readonly winRate: number;
  readonly profitFactor: number;
  readonly ci: ConfidenceInterval;
}

/** Net expectancy summary (bps) with a day-block bootstrap CI of the mean. */
export function summarizeReturns(
  values: readonly BlockedValue[],
  options: Omit<BootstrapOptions, 'statistic'> = {},
): ReturnSummary {
  const raw = values.map((entry) => entry.value);
  const ci = blockBootstrapCi(values, options);
  return {
    n: raw.length,
    days: ci.blocks,
    mean: mean(raw),
    median: median(raw),
    winRate: winRate(raw),
    profitFactor: profitFactor(raw),
    ci,
  };
}

/** UTC day key (`YYYY-MM-DD`) used as bootstrap block. */
export function utcDay(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

/**
 * Multiple-testing reminder for a grid of `cells` hypotheses: the Bonferroni-adjusted
 * per-cell alpha and the probability that at least one null cell looks significant.
 */
export function multipleTestingNote(cells: number, alpha = 0.05): string {
  if (cells <= 1) return `1 hipótesis evaluada; alfa ${alpha}.`;
  const adjusted = alpha / cells;
  const familyWise = 1 - (1 - alpha) ** cells;
  return (
    `${cells} celdas evaluadas: con alfa ${alpha} por celda, la probabilidad de al menos un ` +
    `falso positivo si ninguna tiene ventaja es ≈ ${(familyWise * 100).toFixed(0)} %. ` +
    `Alfa corregido (Bonferroni) ≈ ${adjusted.toExponential(1)}; la mejor celda está sesgada ` +
    `al alza (sesgo de selección) y debe validarse fuera de muestra.`
  );
}
