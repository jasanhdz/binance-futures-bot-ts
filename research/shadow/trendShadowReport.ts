/**
 * Evaluation of the trend-ensemble shadow (stage 6) from what the bot persisted in
 * `<data_dir>/trend-ensemble/`:
 *
 * - realized paper performance: return, Sharpe (with a month-block bootstrap CI once there
 *   are enough days), max drawdown, turnover, cost share and funding;
 * - tracking vs research: the frozen research engine re-run on the same days with the
 *   public data.binance.vision archives (flat before the paper start, same equity). Both
 *   should agree to rounding; any divergence is an implementation or data problem.
 */
import { DAY_MS } from '../backtest/bars';
import { type LoadedData, panelAt } from '../backtest/data';
import { type BacktestResult, type Strategy, runBacktest } from '../backtest/engine';
import { annualizedSharpe, drawdownStats } from '../backtest/metrics';
import { trendStrategy } from '../backtest/strategies';
import { ENS_1D_LS } from '../backtest/trendCandidate';
import { blockBootstrapCi, mean, standardDeviation } from '../lib/stats';
import type {
  TrendDayRecord,
  TrendPaperState,
} from '../../src/strategies/trend-ensemble/application/TrendPaperStore';

/** Minimum number of daily returns before a Sharpe CI is reported. */
export const MIN_DAYS_FOR_CI = 60;

/** Reference: ens-1d-LS out of sample in the trend study v1 (2024-01 → 2026-11). */
export const BACKTEST_REFERENCE = Object.freeze({
  report: 'docs/research/reports/2026-12-trend-following-v1.md',
  window: '2024-01 → 2026-11',
  totalReturn: 0.755,
  sharpe: 0.97,
  sharpeLow: -0.21,
  sharpeHigh: 2.16,
  maxDrawdown: 0.239,
  costShare: 0.196,
});

export interface RealizedMetrics {
  readonly fromDay: string;
  readonly toDay: string;
  readonly days: number;
  readonly returns: number;
  readonly startEquity: number;
  readonly endEquity: number;
  readonly totalReturn: number;
  readonly annualizedReturn: number;
  readonly annualVol: number;
  readonly sharpe: number;
  readonly sharpeCi: { low: number; high: number; blocks: number } | null;
  readonly maxDrawdown: number;
  readonly maxDrawdownDays: number;
  /** Traded notional / mean equity, per year. */
  readonly annualTurnover: number;
  readonly fees: number;
  readonly slippage: number;
  /** Paid (positive) or received (negative). */
  readonly funding: number;
  /** Price PnL before costs and funding. */
  readonly grossPnl: number;
  /** (fees + slippage) / gross PnL, when the gross PnL is positive. */
  readonly costShare: number;
  readonly fills: number;
  readonly averageGross: number;
}

/** Records in [since, until] (inclusive, `YYYY-MM-DD`), oldest first. */
export function selectDays(
  days: readonly TrendDayRecord[],
  since?: string,
  until?: string,
): TrendDayRecord[] {
  return days.filter((d) => (!since || d.day >= since) && (!until || d.day <= until));
}

export function realizedMetrics(days: readonly TrendDayRecord[]): RealizedMetrics | undefined {
  if (days.length === 0) return undefined;
  // The first selected day is the base: its own return happened before the window.
  const returns = days.slice(1).map((d) => d.dailyReturn);
  const startEquity = days[0].equity;
  const endEquity = days[days.length - 1].equity;
  const n = returns.length;
  const ci =
    n >= MIN_DAYS_FOR_CI
      ? blockBootstrapCi(
          days.slice(1).map((d) => ({ block: d.day.slice(0, 7), value: d.dailyReturn })),
          { iterations: 2000, seed: 1, statistic: annualizedSharpe },
        )
      : undefined;
  let fees = 0;
  let slippage = 0;
  let funding = 0;
  let traded = 0;
  let fills = 0;
  // Costs of the base day's rebalance belong to the window (they hit the next day).
  for (const d of days.slice(0, -1)) {
    fees += d.execution.fees;
    slippage += d.execution.slippage;
    traded += d.execution.tradedNotional;
    fills += d.execution.fills.length;
  }
  for (const d of days.slice(1)) funding += d.fundingPaid;
  const net = endEquity - startEquity;
  const grossPnl = net + fees + slippage + funding;
  const dd = drawdownStats(
    days.map((d) => d.day),
    days.map((d) => d.equity),
  );
  const meanEquity = mean(days.map((d) => d.equity));
  return {
    fromDay: days[0].day,
    toDay: days[days.length - 1].day,
    days: days.length,
    returns: n,
    startEquity,
    endEquity,
    totalReturn: endEquity / startEquity - 1,
    annualizedReturn: n > 0 ? mean(returns) * 365 : Number.NaN,
    annualVol: n > 1 ? standardDeviation(returns) * Math.sqrt(365) : Number.NaN,
    sharpe: n > 1 ? annualizedSharpe(returns) : Number.NaN,
    sharpeCi: ci ? { low: ci.low, high: ci.high, blocks: ci.blocks } : null,
    maxDrawdown: dd.maxDrawdown,
    maxDrawdownDays: dd.maxDurationDays,
    annualTurnover: n > 0 ? (traded / meanEquity) * (365 / n) : Number.NaN,
    fees,
    slippage,
    funding,
    grossPnl,
    costShare: grossPnl > 0 ? (fees + slippage) / grossPnl : Number.NaN,
    fills,
    averageGross: mean(days.map((d) => d.targets.grossExposure)),
  };
}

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

/** Frozen ens-1d-LS on the research engine, flat before `firstDecisionDayMs`. */
export function researchRunFrom(
  data: LoadedData,
  symbols: readonly string[],
  firstDecisionDayMs: number,
  initialEquity: number,
): { result: BacktestResult; openTimeMs: Float64Array } {
  // Daily bars from the public 1h archives, exactly like the monitor (complete days only).
  const panel = panelAt(data, symbols, DAY_MS);
  const startIndex = Math.round((firstDecisionDayMs - panel.openTimeMs[0]) / DAY_MS);
  const inner = trendStrategy(ENS_1D_LS.id, ENS_1D_LS.rules, ENS_1D_LS.longOnly);
  const strategy: Strategy = {
    name: `${ENS_1D_LS.id}-shadow-window`,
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
    costs: ENS_1D_LS.costs,
    sizing: ENS_1D_LS.sizing,
    initialEquity,
  });
  return { result, openTimeMs: panel.openTimeMs };
}

/** Day-by-day comparison of the persisted shadow with the research re-run. */
export function trackingVsResearch(
  days: readonly TrendDayRecord[],
  state: Pick<TrendPaperState, 'symbols' | 'firstDecisionDayMs' | 'paperEquityUsdt'>,
  data: LoadedData,
  tolerance = { equity: 1e-9, weight: 1e-9 },
): TrackingResult {
  const { result, openTimeMs } = researchRunFrom(
    data,
    state.symbols,
    state.firstDecisionDayMs,
    state.paperEquityUsdt,
  );
  const n = openTimeMs.length;
  const out: TrackingDay[] = [];
  const uncovered: string[] = [];
  for (const record of days) {
    const t = n ? Math.round((record.dayOpenMs - openTimeMs[0]) / DAY_MS) : -1;
    if (t < 0 || t >= n) {
      uncovered.push(record.day);
      continue;
    }
    let maxWeightDiff = Number.NaN;
    if (t + 1 < n) {
      maxWeightDiff = 0;
      for (const symbol of state.symbols) {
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

const pct = (value: number, digits = 1) =>
  Number.isFinite(value) ? `${(value * 100).toFixed(digits).replace('.', ',')} %` : 'n/d';
const num = (value: number, digits = 2) =>
  Number.isFinite(value) ? value.toFixed(digits).replace('.', ',') : 'n/d';

export function formatTrendShadowReport(input: {
  state: TrendPaperState;
  metrics: RealizedMetrics | undefined;
  tracking: TrackingResult | undefined;
  trackingNote?: string;
  generatedAt: string;
}): string {
  const { state, metrics: m, tracking } = input;
  const lines: string[] = [
    `# Shadow trend-ensemble (${state.candidateId}, ${state.definitionHash})`,
    '',
    `- Generado: ${input.generatedAt}.`,
    `- Cartera de papel: ${state.paperEquityUsdt} USDT, ${state.symbols.length} símbolos, desde el cierre del ${new Date(state.firstDecisionDayMs).toISOString().slice(0, 10)}.`,
    '',
    '## Rendimiento realizado (papel, neto de costes y funding)',
    '',
  ];
  if (!m) lines.push('Sin días procesados en el rango.');
  else
    lines.push(
      `| Métrica | Valor |`,
      `| ------- | ----- |`,
      `| Rango | ${m.fromDay} → ${m.toDay} (${m.returns} retornos diarios) |`,
      `| Equity | ${num(m.startEquity)} → ${num(m.endEquity)} USDT |`,
      `| Rentabilidad | ${pct(m.totalReturn)} (media anualizada ${pct(m.annualizedReturn)}) |`,
      `| Volatilidad anual | ${pct(m.annualVol)} |`,
      `| Sharpe | ${num(m.sharpe)}${m.sharpeCi ? ` [${num(m.sharpeCi.low)}; ${num(m.sharpeCi.high)}] (bootstrap por meses, ${m.sharpeCi.blocks} bloques)` : ` (IC a partir de ${MIN_DAYS_FOR_CI} días)`} |`,
      `| Drawdown máximo | ${pct(m.maxDrawdown)} (${m.maxDrawdownDays} días bajo el pico) |`,
      `| Rotación anual | ${num(m.annualTurnover, 1)}× la equity |`,
      `| Exposición bruta media | ${num(m.averageGross)}× |`,
      `| Operaciones | ${m.fills} |`,
      `| Comisiones + deslizamiento | ${num(m.fees + m.slippage)} USDT (${pct(m.costShare)} de la ganancia bruta) |`,
      `| Funding | ${num(m.funding)} USDT (${m.funding >= 0 ? 'pagado' : 'cobrado'}) |`,
      '',
      `Referencia del backtest (${BACKTEST_REFERENCE.window}, [informe](${BACKTEST_REFERENCE.report})): ` +
        `+${pct(BACKTEST_REFERENCE.totalReturn)}, Sharpe ${num(BACKTEST_REFERENCE.sharpe)} ` +
        `[${num(BACKTEST_REFERENCE.sharpeLow)}; ${num(BACKTEST_REFERENCE.sharpeHigh)}], ` +
        `drawdown ${pct(BACKTEST_REFERENCE.maxDrawdown)}, costes ${pct(BACKTEST_REFERENCE.costShare)} de la ganancia bruta.`,
    );
  lines.push('', '## Seguimiento frente a research', '');
  if (!tracking) lines.push(input.trackingNote ?? 'No calculado.');
  else {
    lines.push(
      `- Días comparados: ${tracking.coveredDays}` +
        (tracking.uncoveredDays.length
          ? ` (sin datos públicos todavía: ${tracking.uncoveredDays.length}, desde ${tracking.uncoveredDays[0]})`
          : ''),
      `- Diferencia máxima de equity: ${tracking.maxEquityRelDiff.toExponential(2)} (relativa)`,
      `- Diferencia máxima de pesos objetivo: ${tracking.maxWeightDiff.toExponential(2)}`,
      `- Tracking error anualizado de los retornos diarios: ${pct(tracking.trackingError, 3)}`,
      tracking.divergentDays.length
        ? `- **DIVERGENCIA en ${tracking.divergentDays.length} día(s)** (primero: ${tracking.divergentDays[0].day}). Es un problema de implementación o de datos: revisar antes de seguir (RUNBOOK).`
        : '- Sin divergencias: el bot reproduce el motor de research.',
    );
    if (input.trackingNote) lines.push(`- ${input.trackingNote}`);
  }
  return `${lines.join('\n')}\n`;
}
