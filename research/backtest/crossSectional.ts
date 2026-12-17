/**
 * Cross-sectional (relative) momentum on a daily panel, for the H2 study
 * (docs/research/reports/2026-12-xsmom-v1.md).
 *
 * At each scheduled rebalance (the engine's `rebalanceAt`), using only bars up to the
 * decision close:
 *   1. Point-in-time eligibility: at least `minBars` daily bars since listing, traded on
 *      the decision day (volume > 0) and a trailing `advDays` average daily quote volume
 *      (close × base volume) of at least `minAdvUsd`.
 *   2. Score: return over `lookbackDays` ending `skipDays` before the decision close, raw
 *      or divided by σ_daily·√lookback (vol-adjusted).
 *   3. Rank (ties broken by symbol name): long the top `fraction`, short the bottom
 *      `fraction` (long/short) or long the top only (long-only). `invert` swaps the
 *      ranking (control).
 *   4. Weights: equal or inverse-volatility within each leg, each leg normalized to a
 *      gross of 1 (so long/short is dollar-neutral), then the whole book is scaled so its
 *      trailing-covariance volatility equals `targetVol`, capped at `maxGross`.
 *
 * Targets are portfolio weights, so the engine must run with `sizing.mode = 'fixed'`.
 */
import { mean, seededRandom, standardDeviation } from '../lib/stats';
import type { StrategyContext, Strategy, SymbolHistory, Targets } from './engine';

export const DAYS_PER_YEAR = 365;

export interface EligibilityRule {
  /** Minimum daily bars since the symbol's first bar (listing age). */
  readonly minBars: number;
  /** Window of the average daily quote volume. */
  readonly advDays: number;
  /** Minimum average daily quote volume (USDT). */
  readonly minAdvUsd: number;
}

export interface XsMomentumConfig {
  readonly lookbackDays: number;
  readonly skipDays: number;
  readonly ranking: 'raw' | 'volAdjusted';
  /** Share of the eligible universe in each leg (1/3 = terciles, 1/5 = quintiles). */
  readonly fraction: number;
  readonly side: 'LS' | 'LO';
  readonly weighting: 'equal' | 'inverseVol';
  /** Annualized volatility target of the whole book (0.2 = 20 %). */
  readonly targetVol: number;
  readonly maxGross: number;
  /** Daily returns used for σ (scores, weights) and the covariance. */
  readonly volLookbackDays: number;
  readonly eligibility: EligibilityRule;
  /** Control: rank on −score (long the losers, short the winners). */
  readonly invert?: boolean;
  /** Minimum eligible symbols to hold any position (otherwise flat). */
  readonly minEligible: number;
}

/** What the strategy decided at one rebalance (used to build matched random controls). */
export interface RebalanceRecord {
  readonly index: number;
  readonly eligible: readonly string[];
  readonly long: readonly string[];
  readonly short: readonly string[];
}

/** Simple return from `close[end − skip − lookback]` to `close[end − skip]`. */
export function trailingReturn(
  close: ArrayLike<number>,
  end: number,
  lookback: number,
  skip = 0,
): number {
  const to = end - skip;
  const from = to - lookback;
  if (from < 0 || to >= close.length) return Number.NaN;
  return close[to] / close[from] - 1;
}

/** The `window` daily simple returns ending at index `end` (inclusive). */
export function trailingReturns(close: ArrayLike<number>, end: number, window: number): number[] {
  const out: number[] = [];
  for (let k = end - window + 1; k <= end; k += 1) {
    if (k < 1) continue;
    out.push(close[k] / close[k - 1] - 1);
  }
  return out;
}

export function isEligible(history: SymbolHistory, rule: EligibilityRule): boolean {
  const n = history.length;
  if (n < rule.minBars || n < rule.advDays) return false;
  if (!(history.volume[n - 1] > 0)) return false;
  let sum = 0;
  for (let k = n - rule.advDays; k < n; k += 1) sum += history.close[k] * history.volume[k];
  return sum / rule.advDays >= rule.minAdvUsd;
}

/**
 * Ranks scores (descending, ties by symbol) and returns the top and bottom
 * `floor(n · fraction)` symbols. Fewer than one per leg → both legs empty.
 */
export function selectBuckets(
  scores: readonly { symbol: string; score: number }[],
  fraction: number,
): { long: string[]; short: string[] } {
  const finite = scores.filter((entry) => Number.isFinite(entry.score));
  const sorted = [...finite].sort(
    (a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0),
  );
  const k = Math.floor(sorted.length * fraction + 1e-9);
  if (k < 1) return { long: [], short: [] };
  return {
    long: sorted.slice(0, k).map((entry) => entry.symbol),
    short: sorted.slice(sorted.length - k).map((entry) => entry.symbol),
  };
}

/** Leg weights summing to `sign` (gross 1), equal or proportional to 1/σ. */
export function legWeights(
  symbols: readonly string[],
  vols: Readonly<Record<string, number>>,
  weighting: 'equal' | 'inverseVol',
  sign: 1 | -1,
): Record<string, number> {
  const raw: Record<string, number> = {};
  let total = 0;
  for (const symbol of symbols) {
    const vol = vols[symbol];
    const value = weighting === 'equal' ? 1 : vol > 0 ? 1 / vol : 0;
    raw[symbol] = value;
    total += value;
  }
  const out: Record<string, number> = {};
  if (!(total > 0)) return out;
  for (const symbol of symbols) out[symbol] = (sign * raw[symbol]) / total;
  return out;
}

/** Annualized sample covariance of aligned daily return series. */
export function annualizedCovariance(
  returns: Readonly<Record<string, readonly number[]>>,
): Record<string, Record<string, number>> {
  const symbols = Object.keys(returns);
  const means: Record<string, number> = {};
  for (const symbol of symbols) means[symbol] = mean(returns[symbol]);
  const cov: Record<string, Record<string, number>> = {};
  for (const a of symbols) cov[a] = {};
  for (let i = 0; i < symbols.length; i += 1) {
    for (let j = i; j < symbols.length; j += 1) {
      const a = symbols[i];
      const b = symbols[j];
      const ra = returns[a];
      const rb = returns[b];
      const n = Math.min(ra.length, rb.length);
      let sum = 0;
      for (let k = 0; k < n; k += 1) sum += (ra[k] - means[a]) * (rb[k] - means[b]);
      const value = n > 1 ? (sum / (n - 1)) * DAYS_PER_YEAR : Number.NaN;
      cov[a][b] = value;
      cov[b][a] = value;
    }
  }
  return cov;
}

/** Scales weights so √(wᵀΣw) = targetVol, then caps Σ|w| at `maxGross`. */
export function scaleToTargetVol(
  weights: Readonly<Record<string, number>>,
  cov: Readonly<Record<string, Readonly<Record<string, number>>>>,
  targetVol: number,
  maxGross: number,
): Record<string, number> {
  const symbols = Object.keys(weights).filter((symbol) => weights[symbol] !== 0);
  let variance = 0;
  for (const a of symbols) {
    for (const b of symbols) variance += weights[a] * weights[b] * (cov[a]?.[b] ?? Number.NaN);
  }
  const out: Record<string, number> = {};
  if (!(variance > 0)) return out;
  let scale = targetVol / Math.sqrt(variance);
  let gross = 0;
  for (const symbol of symbols) gross += Math.abs(weights[symbol]) * scale;
  if (gross > maxGross) scale *= maxGross / gross;
  for (const symbol of symbols) out[symbol] = weights[symbol] * scale;
  return out;
}

interface Snapshot {
  readonly eligible: string[];
  readonly vols: Record<string, number>;
  readonly returns: Record<string, number[]>;
}

function snapshot(
  context: StrategyContext,
  symbols: readonly string[],
  config: XsMomentumConfig,
): Snapshot {
  const eligible: string[] = [];
  const vols: Record<string, number> = {};
  const returns: Record<string, number[]> = {};
  for (const symbol of symbols) {
    const history = context.history(symbol);
    if (!isEligible(history, config.eligibility)) continue;
    const end = history.length - 1;
    const r = trailingReturns(history.close, end, config.volLookbackDays);
    if (r.length < config.volLookbackDays) continue;
    const vol = standardDeviation(r);
    if (!(vol > 0)) continue;
    eligible.push(symbol);
    vols[symbol] = vol;
    returns[symbol] = r;
  }
  return { eligible, vols, returns };
}

/** Final book weights for chosen legs (shared by the strategy and its controls). */
export function bookWeights(
  long: readonly string[],
  short: readonly string[],
  snap: Pick<Snapshot, 'vols' | 'returns'>,
  config: Pick<XsMomentumConfig, 'weighting' | 'targetVol' | 'maxGross'>,
): Record<string, number> {
  const raw = {
    ...legWeights(long, snap.vols, config.weighting, 1),
    ...legWeights(short, snap.vols, config.weighting, -1),
  };
  const members = Object.keys(raw);
  if (members.length === 0) return {};
  const subset: Record<string, number[]> = {};
  for (const symbol of members) subset[symbol] = snap.returns[symbol];
  return scaleToTargetVol(raw, annualizedCovariance(subset), config.targetVol, config.maxGross);
}

function score(history: SymbolHistory, vol: number, config: XsMomentumConfig): number {
  const r = trailingReturn(history.close, history.length - 1, config.lookbackDays, config.skipDays);
  const value = config.ranking === 'raw' ? r : r / (vol * Math.sqrt(config.lookbackDays));
  return config.invert ? -value : value;
}

/**
 * Cross-sectional momentum strategy. `recorder`, when given, receives every rebalance
 * decision (eligible set and legs) so matched random controls can be built afterwards.
 */
export function xsMomentumStrategy(
  name: string,
  config: XsMomentumConfig,
  recorder?: (record: RebalanceRecord) => void,
): Strategy {
  return {
    name,
    create(symbols) {
      return (context): Targets => {
        const snap = snapshot(context, symbols, config);
        let long: string[] = [];
        let short: string[] = [];
        if (snap.eligible.length >= config.minEligible) {
          const scores = snap.eligible.map((symbol) => ({
            symbol,
            score: score(context.history(symbol), snap.vols[symbol], config),
          }));
          const buckets = selectBuckets(scores, config.fraction);
          long = buckets.long;
          short = config.side === 'LS' ? buckets.short : [];
        }
        recorder?.({ index: context.index, eligible: snap.eligible, long, short });
        return bookWeights(long, short, snap, config);
      };
    },
  };
}

/**
 * Picks `size` members: keeps at most `size − changes` survivors of `previous` that are
 * still available (chosen at random), then fills with random available symbols.
 */
export function evolveMembership(
  previous: readonly string[],
  available: readonly string[],
  size: number,
  changes: number,
  random: () => number,
): string[] {
  const pool = new Set(available);
  const survivors = previous.filter((symbol) => pool.has(symbol));
  shuffle(survivors, random);
  const keep = survivors.slice(0, Math.max(0, Math.min(survivors.length, size - changes)));
  const kept = new Set(keep);
  const candidates = available.filter((symbol) => !kept.has(symbol));
  shuffle(candidates, random);
  return [...keep, ...candidates.slice(0, Math.max(0, size - keep.length))].sort();
}

function shuffle<T>(values: T[], random: () => number): void {
  for (let i = values.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
}

/** Symbols entering `next` that were not in `previous`. */
function entries(previous: readonly string[], next: readonly string[]): number {
  const before = new Set(previous);
  return next.filter((symbol) => !before.has(symbol)).length;
}

/**
 * RANDOM control matched to a recorded strategy run: at each of the strategy's
 * rebalances it holds the same number of longs and shorts, drawn at random from the same
 * eligible set, replacing as many members as the strategy replaced that week (so the
 * turnover is comparable), and sized with the same weighting and volatility target.
 */
export function randomMembershipStrategy(
  name: string,
  config: XsMomentumConfig,
  records: readonly RebalanceRecord[],
  seed: number,
): Strategy {
  const byIndex = new Map(records.map((record, i) => [record.index, i]));
  return {
    name: `${name}#random-${seed}`,
    create(symbols) {
      const random = seededRandom(seed);
      let long: string[] = [];
      let short: string[] = [];
      return (context): Targets => {
        const position = byIndex.get(context.index);
        if (position === undefined) return {};
        const record = records[position];
        const prior = position > 0 ? records[position - 1] : undefined;
        const snap = snapshot(context, symbols, config);
        const eligible = record.eligible.filter((symbol) => snap.vols[symbol] > 0);
        long = evolveMembership(
          long,
          eligible,
          record.long.length,
          entries(prior?.long ?? [], record.long),
          random,
        );
        const taken = new Set(long);
        short = evolveMembership(
          short,
          eligible.filter((symbol) => !taken.has(symbol)),
          record.short.length,
          entries(prior?.short ?? [], record.short),
          random,
        );
        return bookWeights(long, short, snap, config);
      };
    },
  };
}

/**
 * Equal-weight long of the point-in-time eligible universe at `gross` (benchmark), or
 * vol-targeted when `targetVol` is given (inverse-vol, same scaling as the strategy).
 */
export function eligibleUniverseLong(
  name: string,
  config: XsMomentumConfig,
  options: { gross?: number; volTargeted?: boolean } = {},
): Strategy {
  return {
    name,
    create(symbols) {
      return (context): Targets => {
        const snap = snapshot(context, symbols, config);
        if (snap.eligible.length < config.minEligible) return {};
        if (options.volTargeted) return bookWeights(snap.eligible, [], snap, config);
        const gross = options.gross ?? 1;
        const out: Record<string, number> = {};
        for (const symbol of snap.eligible) out[symbol] = gross / snap.eligible.length;
        return out;
      };
    },
  };
}
