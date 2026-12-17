/**
 * Tracking of the bot's paper portfolios against the frozen research engine, re-run on the
 * same days with public data (flat before the paper start, same equity). Both must agree to
 * rounding; any divergence is an implementation or data problem, never evidence.
 *
 * - `compareWithResearch`: day records of a paper book vs a research run (equity at each
 *   close, targets vs the weights research applies at the next open);
 * - `xsResearchRunFrom`: the frozen `xs-7d-r1d` exactly as the funding study runs it;
 * - `comboTracking`: the H6 combination recomputed from the two research runs with the
 *   bot's own pure combination code, vs the persisted combination.
 */
import { DAY_MS } from '../backtest/bars';
import { type LoadedData, panelAt } from '../backtest/data';
import { type BacktestResult, type Strategy, runBacktest } from '../backtest/engine';
import { xsCarryStrategy } from '../backtest/funding';
import { XS_7D_R1D } from '../backtest/frozenCandidates';
import { standardDeviation } from '../lib/stats';
import type { PaperDayRecord } from '../../src/strategies/portfolio/application/PaperPortfolioStore';
import type { ComboDayRecord } from '../../src/strategies/combo-trend-funding/application/ComboTrendFundingShadow';
import { comboSeries } from '../../src/strategies/combo-trend-funding/domain/ComboTrendFunding';

export interface TrackingDay {
  readonly day: string;
  readonly botEquity: number;
  readonly researchEquity: number;
  readonly equityRelDiff: number;
  /** Max |w_bot − w_research| over symbols (NaN when research has no next bar yet). */
  readonly maxWeightDiff: number;
}

export interface TrackingResult {
  readonly coveredDays: number;
  readonly uncoveredDays: readonly string[];
  readonly maxEquityRelDiff: number;
  readonly maxWeightDiff: number;
  /** Annualized std of the daily-return differences. */
  readonly trackingError: number;
  readonly divergentDays: readonly TrackingDay[];
  readonly days: readonly TrackingDay[];
}

export interface ResearchRun {
  readonly result: BacktestResult;
  readonly openTimeMs: Float64Array;
}

const DEFAULT_TOLERANCE = { equity: 1e-9, weight: 1e-9 };

function summarize(
  out: TrackingDay[],
  uncovered: string[],
  tolerance: { equity: number; weight: number },
): TrackingResult {
  const diffs: number[] = [];
  for (let i = 1; i < out.length; i += 1) {
    const bot = out[i].botEquity / out[i - 1].botEquity - 1;
    const research = out[i].researchEquity / out[i - 1].researchEquity - 1;
    diffs.push(bot - research);
  }
  const finite = (values: number[]) => values.filter(Number.isFinite);
  return {
    coveredDays: out.length,
    uncoveredDays: uncovered,
    maxEquityRelDiff: Math.max(0, ...finite(out.map((d) => d.equityRelDiff))),
    maxWeightDiff: Math.max(0, ...finite(out.map((d) => d.maxWeightDiff))),
    trackingError: diffs.length > 1 ? standardDeviation(diffs) * Math.sqrt(365) : 0,
    divergentDays: out.filter(
      (d) => d.equityRelDiff > tolerance.equity || d.maxWeightDiff > tolerance.weight,
    ),
    days: out,
  };
}

/** Research covers a day when it has its bar (and, if given, its funding through the close). */
function covered(run: ResearchRun, t: number, fundingThroughMs: number | undefined): boolean {
  const n = run.openTimeMs.length;
  if (t < 0 || t >= n) return false;
  return fundingThroughMs === undefined || run.openTimeMs[t] + DAY_MS <= fundingThroughMs;
}

/** Day-by-day comparison of persisted paper days with a research run. */
export function compareWithResearch(
  days: readonly PaperDayRecord[],
  symbols: readonly string[],
  run: ResearchRun,
  tolerance = DEFAULT_TOLERANCE,
  fundingThroughMs?: number,
): TrackingResult {
  const { result, openTimeMs } = run;
  const n = openTimeMs.length;
  const out: TrackingDay[] = [];
  const uncovered: string[] = [];
  for (const record of days) {
    const t = n ? Math.round((record.dayOpenMs - openTimeMs[0]) / DAY_MS) : -1;
    if (!covered(run, t, fundingThroughMs)) {
      uncovered.push(record.day);
      continue;
    }
    let maxWeightDiff = Number.NaN;
    if (t + 1 < n) {
      maxWeightDiff = 0;
      for (const symbol of symbols) {
        const diff = Math.abs(
          (record.targets.weights[symbol] ?? 0) - result.weights[symbol][t + 1],
        );
        maxWeightDiff = Math.max(maxWeightDiff, diff);
      }
    }
    const researchEquity = result.equity[t];
    out.push({
      day: record.day,
      botEquity: record.equity,
      researchEquity,
      equityRelDiff:
        Math.abs(record.equity - researchEquity) / Math.max(1, Math.abs(researchEquity)),
      maxWeightDiff,
    });
  }
  return summarize(out, uncovered, tolerance);
}

/** Frozen xs-7d-r1d on the research engine (full history), flat before `firstDecisionDayMs`. */
export function xsResearchRunFrom(
  data: LoadedData,
  symbols: readonly string[],
  firstDecisionDayMs: number,
  initialEquity: number,
): ResearchRun {
  const panel = panelAt(data, symbols, DAY_MS);
  const startIndex = Math.round((firstDecisionDayMs - panel.openTimeMs[0]) / DAY_MS);
  const inner = xsCarryStrategy(XS_7D_R1D.id, {
    lookbackDays: XS_7D_R1D.lookbackDays,
    grossWeight: XS_7D_R1D.grossWeight,
    fraction: XS_7D_R1D.fraction,
  });
  const strategy: Strategy = {
    name: `${XS_7D_R1D.id}-shadow-window`,
    create(list) {
      const step = inner.create(list);
      return (context) => {
        const targets = step(context);
        return context.index < startIndex ? {} : targets;
      };
    },
  };
  const result = runBacktest({
    panel,
    funding: data.funding,
    strategy,
    costs: XS_7D_R1D.costs,
    sizing: XS_7D_R1D.sizing,
    rebalanceEveryBars: XS_7D_R1D.rebalanceEvery,
    initialEquity,
  });
  return { result, openTimeMs: panel.openTimeMs };
}

/**
 * The persisted combination vs the same construction applied to the two research runs
 * (daily returns and gross exposures of the research books on the combination's days).
 * Days before the first one both runs cover are skipped; a day is compared only when every
 * day from the base through it is covered (the combination is path dependent).
 */
export function comboTracking(
  days: readonly ComboDayRecord[],
  trend: ResearchRun,
  funding: ResearchRun,
  paperEquityUsdt: number,
  tolerance = DEFAULT_TOLERANCE,
  fundingThroughMs?: number,
): TrackingResult {
  const sleeve = (run: ResearchRun, dayOpenMs: number) => {
    const t = run.openTimeMs.length ? Math.round((dayOpenMs - run.openTimeMs[0]) / DAY_MS) : -1;
    if (!covered(run, t, fundingThroughMs) || t < 1) return undefined;
    return {
      dailyReturn: run.result.equity[t] / run.result.equity[t - 1] - 1,
      grossExposure: run.result.grossExposure[t],
    };
  };
  const coveredDays: string[] = [];
  const trendDays = [];
  const fundingDays = [];
  const uncovered: string[] = [];
  for (const record of days) {
    const a = sleeve(trend, record.dayOpenMs);
    const b = sleeve(funding, record.dayOpenMs);
    if (!a || !b || uncovered.length) {
      uncovered.push(record.day);
      continue;
    }
    coveredDays.push(record.day);
    trendDays.push(a);
    fundingDays.push(b);
  }
  const series = comboSeries(coveredDays, trendDays, fundingDays, paperEquityUsdt);
  const out: TrackingDay[] = series.map((point, i) => {
    const botEquity = days[i].equity;
    return {
      day: point.day,
      botEquity,
      researchEquity: point.equity,
      equityRelDiff: Math.abs(botEquity - point.equity) / Math.max(1, Math.abs(point.equity)),
      maxWeightDiff: Number.NaN,
    };
  });
  return summarize(out, uncovered, tolerance);
}
