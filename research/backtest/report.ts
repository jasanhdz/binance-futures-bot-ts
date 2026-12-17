/** CSV and markdown helpers for backtest reports (markdown numbers use Spanish decimals). */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BacktestResult } from './engine';
import { type PeriodMetrics, dailyEquity } from './metrics';

export type Row = Readonly<Record<string, string | number | boolean | undefined>>;

function csvCell(value: string | number | boolean | undefined): string {
  if (value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: readonly Row[]): string {
  if (rows.length === 0) return '';
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const lines = [columns.join(',')];
  for (const row of rows) lines.push(columns.map((column) => csvCell(row[column])).join(','));
  return `${lines.join('\n')}\n`;
}

export function writeOutput(dir: string, name: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

/** `1,23` style number (Spanish decimal comma); `n/d` when not finite. */
export function num(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'n/d';
  return value.toFixed(digits).replace('-', '−').replace('.', ',');
}

/** Percentage of a fraction: 0.123 → `12,3 %`. */
export function pct(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return 'n/d';
  return `${num(value * 100, digits)} %`;
}

export function ci(estimate: number, low: number, high: number, digits = 2): string {
  return `${num(estimate, digits)} [${num(low, digits)}, ${num(high, digits)}]`;
}

export function markdownTable(
  header: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const lines = [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`];
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
  return lines.join('\n');
}

/** Flat CSV row of period metrics. */
export function metricsRow(metrics: PeriodMetrics): Row {
  const totalCosts = metrics.costs.fees + metrics.costs.slippage + metrics.costs.funding;
  return {
    from: metrics.from,
    to: metrics.to,
    days: metrics.days,
    total_return: metrics.totalReturn,
    cagr: metrics.cagr,
    ann_vol: metrics.annualVol,
    sharpe: metrics.sharpe,
    sharpe_ci_low: metrics.sharpeCi.low,
    sharpe_ci_high: metrics.sharpeCi.high,
    ann_mean_return: metrics.meanReturnCi.estimate,
    ann_mean_ci_low: metrics.meanReturnCi.low,
    ann_mean_ci_high: metrics.meanReturnCi.high,
    psr: metrics.psr,
    sortino: metrics.sortino,
    max_drawdown: metrics.drawdown.maxDrawdown,
    max_dd_days: metrics.drawdown.maxDurationDays,
    dd_peak: metrics.drawdown.peakDay,
    dd_trough: metrics.drawdown.troughDay,
    calmar: metrics.calmar,
    annual_turnover: metrics.annualTurnover,
    avg_gross_exposure: metrics.avgGrossExposure,
    time_in_market: metrics.timeInMarket,
    gross_pnl: metrics.costs.grossPnl,
    fees: metrics.costs.fees,
    slippage: metrics.costs.slippage,
    funding: metrics.costs.funding,
    total_costs: totalCosts,
    cost_share_of_gross: metrics.costShareOfGross,
    trades: metrics.trades.trades,
    hit_rate: metrics.trades.hitRate,
    avg_win: metrics.trades.avgWin,
    avg_loss: metrics.trades.avgLoss,
    expectancy: metrics.trades.expectancy.estimate,
    expectancy_ci_low: metrics.trades.expectancy.low,
    expectancy_ci_high: metrics.trades.expectancy.high,
    avg_bars_held: metrics.trades.avgBars,
  };
}

export function equityCsv(result: BacktestResult): string {
  const series = dailyEquity(result);
  return toCsv(series.days.map((day, i) => ({ day, equity: series.equity[i] })));
}

export function tradesCsv(result: BacktestResult): string {
  return toCsv(
    result.trades.map((trade) => ({
      symbol: trade.symbol,
      side: trade.side,
      entry: new Date(trade.entryTimeMs).toISOString(),
      exit: new Date(trade.exitTimeMs).toISOString(),
      bars: trade.bars,
      entry_price: trade.entryPrice,
      exit_price: trade.exitPrice,
      entry_notional: trade.entryNotional,
      entry_equity: trade.entryEquity,
      gross_pnl: trade.grossPnl,
      fees: trade.fees,
      slippage: trade.slippage,
      funding: trade.funding,
      net_pnl: trade.netPnl,
      net_pct_equity: trade.netPnl / trade.entryEquity,
      open_at_end: trade.openAtEnd,
    })),
  );
}
