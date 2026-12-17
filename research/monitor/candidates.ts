/**
 * Re-runs the two frozen candidates exactly as frozen (definitions imported from
 * `research/backtest/frozenCandidates.ts`, the same ones the studies use) on data up to the
 * as-of month, and summarizes each evaluation window: metrics with month-block bootstrap
 * CIs, random controls and the pre-registered criteria. Also the informational 50/50
 * risk-balanced combination of both candidates.
 */
import { blockBootstrapCi, mean, standardDeviation } from '../lib/stats';
import { DAY_MS, selectSymbols } from '../backtest/bars';
import { firstActiveIndex, percentileRank, randomControlStrategy } from '../backtest/controls';
import { type LoadedData, panelAt } from '../backtest/data';
import { type BacktestResult, type Strategy, runBacktest } from '../backtest/engine';
import { emptyRecorder, randomXsWeights, xsCarryStrategy } from '../backtest/funding';
import {
  DAYS_PER_YEAR,
  annualizedSharpe,
  costTotals,
  dailyEquity,
  drawdownStats,
  periodMetrics,
  periodReturns,
} from '../backtest/metrics';
import { matrixStrategy, trendStrategy } from '../backtest/strategies';
import {
  ENS_1D_LS,
  type FrozenTrendCandidate,
  type FrozenXsCandidate,
  IS_PERIOD,
  XS_7D_R1D,
} from '../backtest/frozenCandidates';
import {
  type CriteriaTally,
  type CriterionResult,
  type EvaluationWindow,
  type WindowId,
  evaluateTrendCriteria,
  evaluateXsCriteria,
  monthsUntilC1,
  tally,
} from './criteria';

/** Same bootstrap as the studies: month blocks, 2000 iterations, seed 1. */
export const BOOTSTRAP = { iterations: 2000, seed: 1 } as const;

export interface WindowSummary {
  readonly window: WindowId;
  readonly from: string;
  readonly to: string;
  readonly days: number;
  readonly totalReturn: number;
  readonly cagr: number;
  readonly annualVol: number;
  readonly sharpe: number;
  readonly sharpeLow: number;
  readonly sharpeHigh: number;
  /** Mean daily net return ×365 and its 95 % CI. */
  readonly meanAnnual: number;
  readonly meanLow: number;
  readonly meanHigh: number;
  readonly maxDrawdown: number;
  /** Cost share as defined by the candidate's study (see `costShareDefinition`). */
  readonly costShare: number;
  readonly costShareDefinition: string;
  readonly randomPercentile: number;
  readonly randomMedianSharpe: number;
  readonly randomSeeds: number;
  readonly criteria: readonly CriterionResult[];
  readonly tally: CriteriaTally;
  /** Estimated extra months until C1 could pass at the current Sharpe (0 = passes, null = never). */
  readonly monthsToC1: number | null;
}

export interface CandidateSummary {
  readonly id: string;
  readonly family: 'tendencia' | 'carry de funding';
  readonly study: string;
  readonly isSharpe: number;
  readonly live: WindowSummary;
  readonly post?: WindowSummary;
}

export interface CandidateRun {
  readonly summary: CandidateSummary;
  /** Daily net returns of the full simulation (for the combination). */
  readonly daily: Map<string, number>;
}

export interface MonitorWindows {
  readonly live: EvaluationWindow;
  readonly post?: EvaluationWindow;
}

function dailyReturnMap(result: BacktestResult): Map<string, number> {
  const series = dailyEquity(result);
  const map = new Map<string, number>();
  for (let i = 1; i < series.days.length; i += 1) {
    map.set(series.days[i], series.equity[i] / series.equity[i - 1] - 1);
  }
  return map;
}

function quantile50(values: readonly number[]): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length === 0 ? Number.NaN : sorted[Math.floor(sorted.length / 2)];
}

/** Window Sharpe of each random control, keyed by window id. */
function controlSharpes(
  controls: readonly BacktestResult[],
  windows: readonly EvaluationWindow[],
): Map<WindowId, number[]> {
  const out = new Map<WindowId, number[]>(windows.map((w) => [w.id, []]));
  for (const control of controls) {
    const series = dailyEquity(control);
    for (const w of windows) {
      out.get(w.id)!.push(annualizedSharpe(periodReturns(series, w.from, w.to).returns));
    }
  }
  return out;
}

function activeWindows(windows: MonitorWindows): EvaluationWindow[] {
  return windows.post ? [windows.live, windows.post] : [windows.live];
}

interface WindowCore {
  readonly days: number;
  readonly fields: Omit<
    WindowSummary,
    | 'costShare'
    | 'costShareDefinition'
    | 'randomPercentile'
    | 'randomMedianSharpe'
    | 'randomSeeds'
    | 'criteria'
    | 'tally'
    | 'monthsToC1'
  >;
  readonly meanCi: { estimate: number; low: number; high: number; blocks: number; n: number };
  readonly metrics: ReturnType<typeof periodMetrics>;
}

function windowCore(result: BacktestResult, window: EvaluationWindow): WindowCore | undefined {
  const m = periodMetrics(result, window.from, window.to, BOOTSTRAP);
  if (m.days === 0) return undefined;
  return {
    days: m.days,
    meanCi: m.meanReturnCi,
    metrics: m,
    fields: {
      window: window.id,
      from: window.from,
      to: window.to,
      days: m.days,
      totalReturn: m.totalReturn,
      cagr: m.cagr,
      annualVol: m.annualVol,
      sharpe: m.sharpe,
      sharpeLow: m.sharpeCi.low,
      sharpeHigh: m.sharpeCi.high,
      meanAnnual: m.meanReturnCi.estimate,
      meanLow: m.meanReturnCi.low,
      meanHigh: m.meanReturnCi.high,
      maxDrawdown: m.drawdown.maxDrawdown,
    },
  };
}

function totalReturnIn(result: BacktestResult, window: EvaluationWindow): number {
  const period = periodReturns(dailyEquity(result), window.from, window.to);
  return period.endEquity / period.startEquity - 1;
}

/** Calendar years of the window and how many had a positive net return inside it. */
export function positiveYearsIn(
  daily: Map<string, number>,
  window: { from: string; to: string },
): { years: number; positive: number } {
  const growth = new Map<string, number>();
  for (const [day, r] of daily) {
    if (day < window.from || day > window.to || !Number.isFinite(r)) continue;
    const year = day.slice(0, 4);
    growth.set(year, (growth.get(year) ?? 1) * (1 + r));
  }
  let positive = 0;
  for (const g of growth.values()) if (g > 1) positive += 1;
  return { years: growth.size, positive };
}

const progress = (log: ((m: string) => void) | undefined, id: string, seed: number, n: number) => {
  if (log && (seed % 25 === 0 || seed === n)) log(`${id}: random control ${seed}/${n}`);
};

/** `ens-1d-LS` with its RANDOM controls, U2 subset (C4) and criteria C1–C6. */
export function runTrendCandidate(
  data: LoadedData,
  windows: MonitorWindows,
  seeds: number,
  log?: (message: string) => void,
  candidate: FrozenTrendCandidate = ENS_1D_LS,
): CandidateRun {
  const panel = panelAt(data, candidate.universe, candidate.intervalMs);
  const subset = selectSymbols(panel, candidate.subsetUniverse);
  const run = (strategy: Strategy, p = panel) =>
    runBacktest({
      panel: p,
      funding: data.funding,
      strategy,
      costs: candidate.costs,
      sizing: candidate.sizing,
    });
  const strategy = () => trendStrategy(candidate.id, candidate.rules, candidate.longOnly);
  const result = run(strategy());
  const subsetResult = run(strategy(), subset);
  const first = firstActiveIndex(result.signals);
  const controls: BacktestResult[] = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    controls.push(
      run(randomControlStrategy(candidate.id, result.signals, first, seed, candidate.longOnly)),
    );
    progress(log, candidate.id, seed, seeds);
  }
  const isSharpe = periodMetrics(result, IS_PERIOD[0], IS_PERIOD[1], BOOTSTRAP).sharpe;
  const sharpes = controlSharpes(controls, activeWindows(windows));
  const summarize = (window: EvaluationWindow): WindowSummary | undefined => {
    const core = windowCore(result, window);
    if (!core) return undefined;
    const m = core.metrics;
    const randomPercentile = percentileRank(m.sharpe, sharpes.get(window.id)!);
    const criteria = evaluateTrendCriteria({
      meanLow: core.fields.meanLow,
      randomPercentile,
      maxDrawdown: core.fields.maxDrawdown,
      subsetTotalReturn: totalReturnIn(subsetResult, window),
      costShareOfGross: m.costShareOfGross,
      isSharpe,
    });
    return {
      ...core.fields,
      costShare: m.costShareOfGross,
      costShareDefinition: '(comisiones + slippage + funding) / PnL bruto',
      randomPercentile,
      randomMedianSharpe: quantile50(sharpes.get(window.id)!),
      randomSeeds: seeds,
      criteria,
      tally: tally(criteria),
      monthsToC1: monthsUntilC1(core.meanCi, core.days),
    };
  };
  const live = summarize(windows.live);
  if (!live) throw new Error(`${candidate.id}: no data in the live OOS window`);
  const post = windows.post ? summarize(windows.post) : undefined;
  return {
    summary: {
      id: candidate.id,
      family: 'tendencia',
      study: candidate.study,
      isSharpe,
      live,
      ...(post ? { post } : {}),
    },
    daily: dailyReturnMap(result),
  };
}

/** (fees + slippage) / (price PnL + funding received) of a window (funding study, C4). */
export function tradingCostShare(result: BacktestResult, from: string, to: string): number {
  const c = costTotals(result, from, to);
  const preCost = c.grossPnl - c.funding;
  return preCost > 0 ? (c.fees + c.slippage) / preCost : Number.NaN;
}

/** `xs-7d-r1d` with its RANDOM-XS controls and criteria C1–C5. */
export function runXsCandidate(
  data: LoadedData,
  windows: MonitorWindows,
  seeds: number,
  log?: (message: string) => void,
  candidate: FrozenXsCandidate = XS_7D_R1D,
): CandidateRun {
  const panel = panelAt(data, candidate.universe, DAY_MS);
  const run = (strategy: Strategy) =>
    runBacktest({
      panel,
      funding: data.funding,
      strategy,
      costs: candidate.costs,
      sizing: candidate.sizing,
      rebalanceEveryBars: candidate.rebalanceEvery,
    });
  const eligible = emptyRecorder(candidate.universe, panel.openTimeMs.length);
  const result = run(
    xsCarryStrategy(candidate.id, {
      lookbackDays: candidate.lookbackDays,
      grossWeight: candidate.grossWeight,
      fraction: candidate.fraction,
      eligibleRecorder: eligible,
    }),
  );
  const controls: BacktestResult[] = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    controls.push(
      run(
        matrixStrategy(
          `${candidate.id}#random-${seed}`,
          randomXsWeights(result.signals, eligible, seed),
        ),
      ),
    );
    progress(log, candidate.id, seed, seeds);
  }
  const daily = dailyReturnMap(result);
  const isSharpe = periodMetrics(result, IS_PERIOD[0], IS_PERIOD[1], BOOTSTRAP).sharpe;
  const sharpes = controlSharpes(controls, activeWindows(windows));
  const summarize = (window: EvaluationWindow): WindowSummary | undefined => {
    const core = windowCore(result, window);
    if (!core) return undefined;
    const randomPercentile = percentileRank(core.fields.sharpe, sharpes.get(window.id)!);
    const costShare = tradingCostShare(result, window.from, window.to);
    const years = positiveYearsIn(daily, window);
    const criteria = evaluateXsCriteria({
      meanLow: core.fields.meanLow,
      randomPercentile,
      maxDrawdown: core.fields.maxDrawdown,
      tradingCostShare: costShare,
      positiveYears: years.positive,
      years: years.years,
      isSharpe,
    });
    return {
      ...core.fields,
      costShare,
      costShareDefinition: '(comisiones + slippage) / (PnL de precio + funding cobrado)',
      randomPercentile,
      randomMedianSharpe: quantile50(sharpes.get(window.id)!),
      randomSeeds: seeds,
      criteria,
      tally: tally(criteria),
      monthsToC1: monthsUntilC1(core.meanCi, core.days),
    };
  };
  const live = summarize(windows.live);
  if (!live) throw new Error(`${candidate.id}: no data in the live OOS window`);
  const post = windows.post ? summarize(windows.post) : undefined;
  return {
    summary: {
      id: candidate.id,
      family: 'carry de funding',
      study: candidate.study,
      isSharpe,
      live,
      ...(post ? { post } : {}),
    },
    daily,
  };
}

/** Days and returns of a day → return map, sorted by day. */
function sortedSeries(map: Map<string, number>): { days: string[]; returns: number[] } {
  const days = [...map.keys()].sort();
  return { days, returns: days.map((day) => map.get(day)!) };
}

/**
 * 50/50 risk-balanced combination: each day the two sleeves are weighted by the inverse of
 * their trailing `lookback`-day volatility (known before the day), normalized to sum 1, so
 * neither sleeve dominates the risk. Equal weights until both have `minObservations`.
 * No extra leverage and no cost for rebalancing between sleeves (informational only).
 */
export function combineRiskBalanced(
  a: Map<string, number>,
  b: Map<string, number>,
  lookback = 60,
  minObservations = 20,
): Map<string, number> {
  const days = [...a.keys()].filter((day) => b.has(day)).sort();
  const out = new Map<string, number>();
  const histA: number[] = [];
  const histB: number[] = [];
  for (const day of days) {
    const ra = a.get(day)!;
    const rb = b.get(day)!;
    let wa = 0.5;
    if (histA.length >= minObservations) {
      const sa = standardDeviation(histA.slice(-lookback));
      const sb = standardDeviation(histB.slice(-lookback));
      if (sa > 0 && sb > 0) wa = 1 / sa / (1 / sa + 1 / sb);
    }
    out.set(day, wa * ra + (1 - wa) * rb);
    histA.push(ra);
    histB.push(rb);
  }
  return out;
}

export interface SeriesWindowSummary {
  readonly window: WindowId;
  readonly from: string;
  readonly to: string;
  readonly days: number;
  readonly totalReturn: number;
  readonly sharpe: number;
  readonly sharpeLow: number;
  readonly sharpeHigh: number;
  readonly meanAnnual: number;
  readonly meanLow: number;
  readonly meanHigh: number;
  readonly maxDrawdown: number;
  readonly correlation: number;
}

function correlationOf(xs: readonly number[], ys: readonly number[]): number {
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i += 1) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : Number.NaN;
}

/** Metrics of a daily return series inside a window (used for the combination). */
export function seriesWindowSummary(
  combined: Map<string, number>,
  a: Map<string, number>,
  b: Map<string, number>,
  window: EvaluationWindow,
): SeriesWindowSummary | undefined {
  const series = sortedSeries(combined);
  const days: string[] = [];
  const returns: number[] = [];
  for (let i = 0; i < series.days.length; i += 1) {
    if (series.days[i] < window.from || series.days[i] > window.to) continue;
    days.push(series.days[i]);
    returns.push(series.returns[i]);
  }
  if (days.length === 0) return undefined;
  const blocked = returns.map((value, i) => ({ block: days[i].slice(0, 7), value }));
  const sharpeCi = blockBootstrapCi(blocked, { ...BOOTSTRAP, statistic: annualizedSharpe });
  const meanCi = blockBootstrapCi(blocked, BOOTSTRAP);
  const curve = [1];
  for (const r of returns) curve.push(curve[curve.length - 1] * (1 + r));
  return {
    window: window.id,
    from: window.from,
    to: window.to,
    days: days.length,
    totalReturn: curve[curve.length - 1] - 1,
    sharpe: annualizedSharpe(returns),
    sharpeLow: sharpeCi.low,
    sharpeHigh: sharpeCi.high,
    meanAnnual: meanCi.estimate * DAYS_PER_YEAR,
    meanLow: meanCi.low * DAYS_PER_YEAR,
    meanHigh: meanCi.high * DAYS_PER_YEAR,
    maxDrawdown: drawdownStats(['start', ...days], curve).maxDrawdown,
    correlation: correlationOf(
      days.map((day) => a.get(day)!),
      days.map((day) => b.get(day)!),
    ),
  };
}
