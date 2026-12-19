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

// ---------------------------------------------------------------------------
// Sharpe-ratio inference (probabilistic / deflated Sharpe, Bailey & López de Prado)

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 via erf; |error| < 1.5e-7). */
export function normalCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Standard normal quantile (Acklam's rational approximation; relative error < 1.2e-9). */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) {
    if (p === 0) return Number.NEGATIVE_INFINITY;
    if (p === 1) return Number.POSITIVE_INFINITY;
    return Number.NaN;
  }
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p > 1 - low) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return (
      -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

/** Sample skewness and (non-excess) kurtosis. */
export function skewKurtosis(values: readonly number[]): { skew: number; kurtosis: number } {
  const n = values.length;
  if (n < 3) return { skew: Number.NaN, kurtosis: Number.NaN };
  const m = mean(values);
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const value of values) {
    const d = value - m;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  m2 /= n;
  m3 /= n;
  m4 /= n;
  return { skew: m3 / m2 ** 1.5, kurtosis: m4 / (m2 * m2) };
}

/**
 * Probabilistic Sharpe ratio: P(true per-period Sharpe > `benchmark`) given the observed
 * per-period returns, corrected for skewness and kurtosis.
 */
export function probabilisticSharpe(returns: readonly number[], benchmark = 0): number {
  const n = returns.length;
  const sd = standardDeviation(returns);
  if (n < 3 || !(sd > 0)) return Number.NaN;
  const sr = mean(returns) / sd;
  const { skew, kurtosis } = skewKurtosis(returns);
  const denominator = Math.sqrt(Math.max(1e-12, 1 - skew * sr + ((kurtosis - 1) / 4) * sr * sr));
  return normalCdf(((sr - benchmark) * Math.sqrt(n - 1)) / denominator);
}

/**
 * Expected maximum of `trials` independent null Sharpe estimates with variance
 * `variance` (per-period units): the benchmark of the deflated Sharpe ratio.
 */
export function expectedMaxSharpe(trials: number, variance: number): number {
  if (trials <= 1) return 0;
  const gamma = 0.5772156649015329;
  return (
    Math.sqrt(variance) *
    ((1 - gamma) * normalQuantile(1 - 1 / trials) +
      gamma * normalQuantile(1 - 1 / (trials * Math.E)))
  );
}

// ---------------------------------------------------------------------------
// Multiple testing and cluster-robust mean tests

/**
 * Holm step-down adjusted p-values (family-wise error control under any dependence).
 * Returns adjusted p-values in the input order; reject H_i at level alpha iff
 * `adjusted[i] < alpha`. Non-finite p-values are treated as 1.
 */
export function holmAdjust(pValues: readonly number[]): number[] {
  const m = pValues.length;
  const order = pValues
    .map((p, index) => ({ p: Number.isFinite(p) ? p : 1, index }))
    .sort((a, b) => a.p - b.p || a.index - b.index);
  const adjusted = new Array<number>(m).fill(1);
  let running = 0;
  order.forEach(({ p, index }, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * p));
    adjusted[index] = running;
  });
  return adjusted;
}

export interface ClusteredMeanTest {
  readonly mean: number;
  readonly standardError: number;
  readonly z: number;
  /** One-sided p-value of H1: mean > 0 (normal approximation). */
  readonly pOneSided: number;
  readonly clusters: number;
  readonly n: number;
}

/**
 * Mean with a cluster-robust (block) standard error: observations in the same block may
 * be correlated, blocks are treated as independent. Uses the CR1 small-sample factor
 * G/(G−1). With fewer than 2 blocks the test is undefined (p = NaN).
 */
export function clusteredMeanTest(values: readonly BlockedValue[]): ClusteredMeanTest {
  const n = values.length;
  const groups = groupByBlock(values);
  const g = groups.length;
  const m = n === 0 ? Number.NaN : values.reduce((sum, v) => sum + v.value, 0) / n;
  if (g < 2 || n === 0) {
    return {
      mean: m,
      standardError: Number.NaN,
      z: Number.NaN,
      pOneSided: Number.NaN,
      clusters: g,
      n,
    };
  }
  let sumSquares = 0;
  for (const group of groups) {
    let residual = 0;
    for (const value of group) residual += value - m;
    sumSquares += residual * residual;
  }
  const standardError = Math.sqrt(((g / (g - 1)) * sumSquares) / (n * n));
  const z = standardError > 0 ? m / standardError : Number.NaN;
  const pOneSided = Number.isFinite(z) ? normalCdf(-z) : Number.NaN;
  return { mean: m, standardError, z, pOneSided, clusters: g, n };
}
