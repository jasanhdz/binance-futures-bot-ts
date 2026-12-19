/**
 * Deterministic binary classifiers of the H5 meta-labeling study
 * (docs/research/reports/2026-12-metalabeling-h5-v1.md): L2 logistic regression (Newton /
 * IRLS, unpenalized intercept) and gradient-boosted decision stumps (depth 1, logistic
 * loss, Newton leaf values, thresholds on fixed quantiles). No randomness anywhere: the
 * same inputs always give bit-identical models.
 */

export interface Classifier {
  /** Probability of the positive class for one standardized feature row. */
  predict(x: ArrayLike<number>): number;
}

const sigmoid = (z: number): number =>
  z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));

/** Solves the symmetric positive-definite system A·x = b (Cholesky); A is row-major p×p. */
export function solveSpd(a: Float64Array, b: Float64Array, p: number): Float64Array {
  const l = new Float64Array(p * p);
  for (let i = 0; i < p; i += 1) {
    for (let j = 0; j <= i; j += 1) {
      let sum = a[i * p + j];
      for (let k = 0; k < j; k += 1) sum -= l[i * p + k] * l[j * p + k];
      if (i === j) {
        if (!(sum > 0)) throw new Error('solveSpd: matrix is not positive definite');
        l[i * p + i] = Math.sqrt(sum);
      } else {
        l[i * p + j] = sum / l[j * p + j];
      }
    }
  }
  const y = new Float64Array(p);
  for (let i = 0; i < p; i += 1) {
    let sum = b[i];
    for (let k = 0; k < i; k += 1) sum -= l[i * p + k] * y[k];
    y[i] = sum / l[i * p + i];
  }
  const x = new Float64Array(p);
  for (let i = p - 1; i >= 0; i -= 1) {
    let sum = y[i];
    for (let k = i + 1; k < p; k += 1) sum -= l[k * p + i] * x[k];
    x[i] = sum / l[i * p + i];
  }
  return x;
}

export interface LogisticModel extends Classifier {
  readonly intercept: number;
  readonly coefficients: readonly number[];
  readonly iterations: number;
}

/**
 * Minimizes −Σ log-likelihood + (λ/2)·‖β‖² (intercept not penalized) by Newton's method.
 * `rows` are standardized feature vectors, `labels` are 0/1.
 */
export function fitLogistic(
  rows: readonly ArrayLike<number>[],
  labels: readonly number[],
  lambda: number,
  options: { maxIterations?: number; tolerance?: number } = {},
): LogisticModel {
  const n = rows.length;
  if (n === 0) throw new Error('fitLogistic: no rows');
  const f = rows[0].length;
  const p = f + 1;
  const maxIterations = options.maxIterations ?? 50;
  const tolerance = options.tolerance ?? 1e-9;
  const beta = new Float64Array(p);
  const positives = labels.reduce((sum, y) => sum + y, 0);
  const rate = Math.min(1 - 1e-6, Math.max(1e-6, positives / n));
  beta[0] = Math.log(rate / (1 - rate));
  let iterations = 0;
  const z = new Float64Array(p);
  for (; iterations < maxIterations; iterations += 1) {
    const hessian = new Float64Array(p * p);
    const gradient = new Float64Array(p);
    for (let i = 0; i < n; i += 1) {
      const row = rows[i];
      z[0] = 1;
      for (let j = 0; j < f; j += 1) z[j + 1] = row[j];
      let eta = 0;
      for (let j = 0; j < p; j += 1) eta += beta[j] * z[j];
      const mu = sigmoid(eta);
      const w = mu * (1 - mu);
      const residual = labels[i] - mu;
      for (let a = 0; a < p; a += 1) {
        gradient[a] += residual * z[a];
        const wa = w * z[a];
        for (let b = 0; b <= a; b += 1) hessian[a * p + b] += wa * z[b];
      }
    }
    for (let a = 1; a < p; a += 1) {
      gradient[a] -= lambda * beta[a];
      hessian[a * p + a] += lambda;
    }
    hessian[0] += 1e-9;
    for (let a = 0; a < p; a += 1)
      for (let b = 0; b < a; b += 1) hessian[b * p + a] = hessian[a * p + b];
    const step = solveSpd(hessian, gradient, p);
    let change = 0;
    for (let j = 0; j < p; j += 1) {
      beta[j] += step[j];
      change = Math.max(change, Math.abs(step[j]));
    }
    if (change < tolerance) {
      iterations += 1;
      break;
    }
  }
  const coefficients = Array.from(beta.subarray(1));
  const intercept = beta[0];
  return {
    intercept,
    coefficients,
    iterations,
    predict(x) {
      let eta = intercept;
      for (let j = 0; j < f; j += 1) eta += coefficients[j] * x[j];
      return sigmoid(eta);
    },
  };
}

export interface Stump {
  readonly feature: number;
  readonly threshold: number;
  /** Additive log-odds update for x[feature] ≤ threshold. */
  readonly left: number;
  readonly right: number;
}

export interface StumpModel extends Classifier {
  readonly base: number;
  readonly stumps: readonly Stump[];
}

export interface StumpOptions {
  readonly rounds: number;
  readonly learningRate?: number;
  /** Candidate thresholds per feature: quantiles k/bins, k = 1 … bins−1 (default 16). */
  readonly bins?: number;
  /** L2 regularization of leaf values (added to the hessian sum, default 1). */
  readonly leafLambda?: number;
}

/** Gradient boosting of depth-1 trees on the logistic loss (Newton leaf values). */
export function fitStumps(
  rows: readonly ArrayLike<number>[],
  labels: readonly number[],
  options: StumpOptions,
): StumpModel {
  const n = rows.length;
  if (n === 0) throw new Error('fitStumps: no rows');
  const f = rows[0].length;
  const bins = options.bins ?? 16;
  const lr = options.learningRate ?? 0.1;
  const leafLambda = options.leafLambda ?? 1;
  // Fixed candidate thresholds (distinct quantiles) and the bin of each value.
  const thresholds: number[][] = [];
  const binOf: Uint8Array[] = [];
  for (let j = 0; j < f; j += 1) {
    const sorted = Float64Array.from(rows, (row) => row[j]).sort();
    const cuts: number[] = [];
    for (let k = 1; k < bins; k += 1) {
      const value = sorted[Math.min(n - 1, Math.floor((k / bins) * n))];
      if (cuts.length === 0 || value > cuts[cuts.length - 1]) cuts.push(value);
    }
    thresholds.push(cuts);
    const column = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) {
      const value = rows[i][j];
      let b = 0;
      while (b < cuts.length && value > cuts[b]) b += 1;
      column[i] = b; // value ≤ cuts[b] (or b = cuts.length: above every cut)
    }
    binOf.push(column);
  }
  const positives = labels.reduce((sum, y) => sum + y, 0);
  const rate = Math.min(1 - 1e-6, Math.max(1e-6, positives / n));
  const base = Math.log(rate / (1 - rate));
  const score = new Float64Array(n).fill(base);
  const g = new Float64Array(n);
  const h = new Float64Array(n);
  const stumps: Stump[] = [];
  for (let round = 0; round < options.rounds; round += 1) {
    let gTotal = 0;
    let hTotal = 0;
    for (let i = 0; i < n; i += 1) {
      const p = sigmoid(score[i]);
      g[i] = labels[i] - p;
      h[i] = p * (1 - p);
      gTotal += g[i];
      hTotal += h[i];
    }
    let best:
      | { gain: number; feature: number; cut: number; left: number; right: number }
      | undefined;
    for (let j = 0; j < f; j += 1) {
      const cuts = thresholds[j];
      if (cuts.length === 0) continue;
      const gBin = new Float64Array(cuts.length + 1);
      const hBin = new Float64Array(cuts.length + 1);
      const column = binOf[j];
      for (let i = 0; i < n; i += 1) {
        gBin[column[i]] += g[i];
        hBin[column[i]] += h[i];
      }
      let gLeft = 0;
      let hLeft = 0;
      for (let c = 0; c < cuts.length; c += 1) {
        gLeft += gBin[c];
        hLeft += hBin[c];
        const gRight = gTotal - gLeft;
        const hRight = hTotal - hLeft;
        const gain =
          (gLeft * gLeft) / (hLeft + leafLambda) + (gRight * gRight) / (hRight + leafLambda);
        if (!best || gain > best.gain + 1e-12) {
          best = {
            gain,
            feature: j,
            cut: c,
            left: (lr * gLeft) / (hLeft + leafLambda),
            right: (lr * gRight) / (hRight + leafLambda),
          };
        }
      }
    }
    if (!best) break;
    const stump: Stump = {
      feature: best.feature,
      threshold: thresholds[best.feature][best.cut],
      left: best.left,
      right: best.right,
    };
    stumps.push(stump);
    const column = binOf[best.feature];
    for (let i = 0; i < n; i += 1) score[i] += column[i] <= best.cut ? stump.left : stump.right;
  }
  return {
    base,
    stumps,
    predict(x) {
      let s = base;
      for (const stump of stumps)
        s += x[stump.feature] <= stump.threshold ? stump.left : stump.right;
      return sigmoid(s);
    },
  };
}

/** Mean binary log-loss of probabilities `p` against 0/1 `labels`. */
export function logLoss(p: readonly number[], labels: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < p.length; i += 1) {
    const q = Math.min(1 - 1e-12, Math.max(1e-12, p[i]));
    sum -= labels[i] === 1 ? Math.log(q) : Math.log(1 - q);
  }
  return sum / p.length;
}

/** Area under the ROC curve (ties count half). */
export function auc(p: readonly number[], labels: readonly number[]): number {
  const order = p
    .map((value, index) => ({ value, y: labels[index] }))
    .sort((a, b) => a.value - b.value);
  let rankSumPositive = 0;
  let positives = 0;
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].value === order[i].value) j += 1;
    const averageRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) {
      if (order[k].y === 1) {
        rankSumPositive += averageRank;
        positives += 1;
      }
    }
    i = j + 1;
  }
  const negatives = order.length - positives;
  if (positives === 0 || negatives === 0) return Number.NaN;
  return (rankSumPositive - (positives * (positives + 1)) / 2) / (positives * negatives);
}

/** Mean squared error of probabilities (Brier score). */
export function brier(p: readonly number[], labels: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < p.length; i += 1) sum += (p[i] - labels[i]) ** 2;
  return sum / p.length;
}
