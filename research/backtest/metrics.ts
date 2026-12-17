/**
 * Performance metrics for backtest results, computed on DAILY returns (equity sampled at
 * each UTC day close) so strategies on different bar intervals are comparable.
 *
 * Confidence intervals use the month-block bootstrap from `research/lib/stats.ts`
 * (whole calendar months resampled with replacement), which keeps the serial
 * correlation of trend-following returns inside a block.
 */
import {
  type ConfidenceInterval,
  blockBootstrapCi,
  mean,
  probabilisticSharpe,
  standardDeviation,
} from '../lib/stats';
import { DAY_MS } from './bars';
import type { BacktestResult, TradeRecord } from './engine';

export const DAYS_PER_YEAR = 365;

export interface DailySeries {
  /** UTC days `YYYY-MM-DD`. */
  readonly days: readonly string[];
  /** Equity at the close of each day. */
  readonly equity: readonly number[];
}

function dayOf(closeTimeMs: number): string {
  // A bar closing exactly at 00:00 belongs to the previous day.
  return new Date(closeTimeMs - 1).toISOString().slice(0, 10);
}

/** Last equity value of each UTC day, starting with a synthetic point for the initial equity. */
export function dailyEquity(result: BacktestResult): DailySeries {
  const days: string[] = [];
  const equity: number[] = [];
  const n = result.equity.length;
  if (n === 0) return { days, equity };
  days.push(dayOf(result.closeTimeMs[0] - result.intervalMs));
  equity.push(result.initialEquity);
  for (let t = 0; t < n; t += 1) {
    const day = dayOf(result.closeTimeMs[t]);
    if (days[days.length - 1] === day) equity[equity.length - 1] = result.equity[t];
    else {
      days.push(day);
      equity.push(result.equity[t]);
    }
  }
  return { days, equity };
}

export interface PeriodReturns {
  readonly days: readonly string[];
  readonly returns: readonly number[];
  readonly startEquity: number;
  readonly endEquity: number;
}

/** Daily simple returns of the days in [fromDay, toDay] (inclusive). */
export function periodReturns(series: DailySeries, fromDay: string, toDay: string): PeriodReturns {
  const days: string[] = [];
  const returns: number[] = [];
  let startEquity = Number.NaN;
  let endEquity = Number.NaN;
  for (let i = 1; i < series.days.length; i += 1) {
    const day = series.days[i];
    if (day < fromDay || day > toDay) continue;
    if (days.length === 0) startEquity = series.equity[i - 1];
    days.push(day);
    returns.push(series.equity[i] / series.equity[i - 1] - 1);
    endEquity = series.equity[i];
  }
  return { days, returns, startEquity, endEquity };
}

export function annualizedSharpe(returns: readonly number[]): number {
  const sd = standardDeviation(returns);
  if (!(sd > 0)) return Number.NaN;
  return (mean(returns) / sd) * Math.sqrt(DAYS_PER_YEAR);
}

export function annualizedSortino(returns: readonly number[]): number {
  if (returns.length < 2) return Number.NaN;
  let downside = 0;
  for (const r of returns) if (r < 0) downside += r * r;
  const dd = Math.sqrt(downside / returns.length);
  if (!(dd > 0)) return Number.NaN;
  return (mean(returns) / dd) * Math.sqrt(DAYS_PER_YEAR);
}

export interface DrawdownStats {
  /** Largest peak-to-trough loss as a positive fraction. */
  readonly maxDrawdown: number;
  /** Longest time (days) spent below a previous peak. */
  readonly maxDurationDays: number;
  readonly peakDay?: string;
  readonly troughDay?: string;
}

export function drawdownStats(days: readonly string[], equity: readonly number[]): DrawdownStats {
  let peak = Number.NEGATIVE_INFINITY;
  let peakIndex = 0;
  let maxDrawdown = 0;
  let maxDuration = 0;
  let peakDay: string | undefined;
  let troughDay: string | undefined;
  for (let i = 0; i < equity.length; i += 1) {
    if (equity[i] >= peak) {
      peak = equity[i];
      peakIndex = i;
    } else {
      const drawdown = 1 - equity[i] / peak;
      if (drawdown > maxDrawdown) {
        maxDrawdown = drawdown;
        peakDay = days[peakIndex];
        troughDay = days[i];
      }
      maxDuration = Math.max(maxDuration, i - peakIndex);
    }
  }
  return { maxDrawdown, maxDurationDays: maxDuration, peakDay, troughDay };
}

export interface CostTotals {
  readonly grossPnl: number;
  readonly fees: number;
  readonly slippage: number;
  /** Net funding paid (negative = received). */
  readonly funding: number;
  readonly tradedNotional: number;
}

/** Sums the per-bar breakdown over bars whose close day is in [fromDay, toDay]. */
export function costTotals(result: BacktestResult, fromDay: string, toDay: string): CostTotals {
  let grossPnl = 0;
  let fees = 0;
  let slippage = 0;
  let funding = 0;
  let tradedNotional = 0;
  for (let t = 0; t < result.closeTimeMs.length; t += 1) {
    const day = dayOf(result.closeTimeMs[t]);
    if (day < fromDay || day > toDay) continue;
    grossPnl += result.barGrossPnl[t];
    fees += result.barFees[t];
    slippage += result.barSlippage[t];
    funding += result.barFunding[t];
    tradedNotional += result.barTradedNotional[t];
  }
  return { grossPnl, fees, slippage, funding, tradedNotional };
}

export interface TradeStats {
  readonly trades: number;
  readonly hitRate: number;
  /** Average winning / losing trade, net PnL as a fraction of equity at entry. */
  readonly avgWin: number;
  readonly avgLoss: number;
  /** Net expectancy per trade (fraction of equity at entry) with a month-block CI. */
  readonly expectancy: ConfidenceInterval;
  readonly avgBars: number;
}

export function tradeStats(
  trades: readonly TradeRecord[],
  fromDay: string,
  toDay: string,
  options: { iterations?: number; seed?: number } = {},
): TradeStats {
  const selected = trades.filter((trade) => {
    const day = dayOf(trade.exitTimeMs);
    return day >= fromDay && day <= toDay;
  });
  const values = selected.map((trade) => trade.netPnl / trade.entryEquity);
  const wins = values.filter((v) => v > 0);
  const losses = values.filter((v) => v <= 0);
  const expectancy = blockBootstrapCi(
    selected.map((trade, i) => ({ block: dayOf(trade.exitTimeMs).slice(0, 7), value: values[i] })),
    { iterations: options.iterations ?? 2000, seed: options.seed ?? 1 },
  );
  return {
    trades: selected.length,
    hitRate: selected.length === 0 ? Number.NaN : wins.length / selected.length,
    avgWin: mean(wins),
    avgLoss: mean(losses),
    expectancy,
    avgBars: mean(selected.map((trade) => trade.bars)),
  };
}

export interface PeriodMetrics {
  readonly from: string;
  readonly to: string;
  readonly days: number;
  readonly totalReturn: number;
  readonly cagr: number;
  readonly annualVol: number;
  readonly sharpe: number;
  /** Month-block bootstrap CI of the annualized Sharpe. */
  readonly sharpeCi: ConfidenceInterval;
  /** Month-block bootstrap CI of the mean daily return (annualized ×365, arithmetic). */
  readonly meanReturnCi: ConfidenceInterval;
  /** Probability that the true Sharpe > 0 (PSR, skew/kurtosis corrected). */
  readonly psr: number;
  readonly sortino: number;
  readonly drawdown: DrawdownStats;
  readonly calmar: number;
  /** Traded notional / average equity, per year. */
  readonly annualTurnover: number;
  /** Mean gross exposure (Σ|notional| / equity) and share of bars with a position. */
  readonly avgGrossExposure: number;
  readonly timeInMarket: number;
  readonly costs: CostTotals;
  /** (fees + slippage + funding) / gross PnL; NaN when gross PnL ≤ 0. */
  readonly costShareOfGross: number;
  readonly trades: TradeStats;
}

export function periodMetrics(
  result: BacktestResult,
  fromDay: string,
  toDay: string,
  options: { iterations?: number; seed?: number } = {},
): PeriodMetrics {
  const series = dailyEquity(result);
  const period = periodReturns(series, fromDay, toDay);
  const { returns, days } = period;
  const bootstrap = { iterations: options.iterations ?? 2000, seed: options.seed ?? 1 };
  const blocked = returns.map((value, i) => ({ block: days[i].slice(0, 7), value }));
  const totalReturn = period.endEquity / period.startEquity - 1;
  const years = returns.length / DAYS_PER_YEAR;
  const cagr =
    years > 0 && period.endEquity > 0 ? (1 + totalReturn) ** (1 / years) - 1 : Number.NaN;
  const curve = [period.startEquity];
  for (const r of returns) curve.push(curve[curve.length - 1] * (1 + r));
  const drawdown = drawdownStats(['start', ...days], curve);
  const costs = costTotals(result, fromDay, toDay);
  let exposureSum = 0;
  let exposureCount = 0;
  let inMarket = 0;
  let equitySum = 0;
  for (let t = 0; t < result.closeTimeMs.length; t += 1) {
    const day = dayOf(result.closeTimeMs[t]);
    if (day < fromDay || day > toDay) continue;
    const exposure = result.grossExposure[t];
    exposureSum += Number.isFinite(exposure) ? exposure : 0;
    if (exposure > 0) inMarket += 1;
    equitySum += result.equity[t];
    exposureCount += 1;
  }
  const avgEquity = exposureCount > 0 ? equitySum / exposureCount : Number.NaN;
  const totalCosts = costs.fees + costs.slippage + costs.funding;
  return {
    from: fromDay,
    to: toDay,
    days: returns.length,
    totalReturn,
    cagr,
    annualVol: standardDeviation(returns) * Math.sqrt(DAYS_PER_YEAR),
    sharpe: annualizedSharpe(returns),
    sharpeCi: blockBootstrapCi(blocked, { ...bootstrap, statistic: annualizedSharpe }),
    meanReturnCi: annualizeCi(blockBootstrapCi(blocked, bootstrap)),
    psr: probabilisticSharpe(returns, 0),
    sortino: annualizedSortino(returns),
    drawdown,
    calmar: drawdown.maxDrawdown > 0 ? cagr / drawdown.maxDrawdown : Number.NaN,
    annualTurnover: years > 0 ? costs.tradedNotional / avgEquity / years : Number.NaN,
    avgGrossExposure: exposureCount > 0 ? exposureSum / exposureCount : Number.NaN,
    timeInMarket: exposureCount > 0 ? inMarket / exposureCount : Number.NaN,
    costs,
    costShareOfGross: costs.grossPnl > 0 ? totalCosts / costs.grossPnl : Number.NaN,
    trades: tradeStats(result.trades, fromDay, toDay, bootstrap),
  };
}

function annualizeCi(ci: ConfidenceInterval): ConfidenceInterval {
  return {
    ...ci,
    estimate: ci.estimate * DAYS_PER_YEAR,
    low: ci.low * DAYS_PER_YEAR,
    high: ci.high * DAYS_PER_YEAR,
  };
}

/** Calendar-year breakdown: return, vol, Sharpe and max drawdown per year. */
export function yearlyBreakdown(
  result: BacktestResult,
): { year: string; ret: number; vol: number; sharpe: number; maxDrawdown: number }[] {
  const series = dailyEquity(result);
  const years = [...new Set(series.days.slice(1).map((day) => day.slice(0, 4)))];
  return years.map((year) => {
    const period = periodReturns(series, `${year}-01-01`, `${year}-12-31`);
    const curve = [period.startEquity];
    for (const r of period.returns) curve.push(curve[curve.length - 1] * (1 + r));
    return {
      year,
      ret: period.endEquity / period.startEquity - 1,
      vol: standardDeviation(period.returns) * Math.sqrt(DAYS_PER_YEAR),
      sharpe: annualizedSharpe(period.returns),
      maxDrawdown: drawdownStats(['start', ...period.days], curve).maxDrawdown,
    };
  });
}

/** Number of whole days between two `YYYY-MM-DD` strings (helper for reports). */
export function daysBetween(fromDay: string, toDay: string): number {
  return Math.round(
    (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS,
  );
}
