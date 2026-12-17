/**
 * Weekly summary of the three shadow portfolios (trend-ensemble, funding-xs and the H6
 * combination), from what the bot persisted in `<data_dir>/` plus the research engine re-run
 * on public data for the tracking. Pure: the CLI loads the files and the public data.
 *
 * For each portfolio: return of the ISO week and since the paper start, max drawdown since
 * the start, gross/net exposure at the last close of the week, funding paid or received and
 * trading costs (week and cumulative), tracking vs research over the same days, and a
 * plain-language status:
 *
 * - "sigue al backtest": every compared day matches research (equity and targets);
 * - "desvío — revisar": at least one day diverges (implementation or data problem);
 * - "sin comparar todavía": no day of the week has public data yet (or `--no-research`);
 * - "sin datos": the portfolio has not processed any day.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LoadedData } from '../backtest/data';
import { drawdownStats } from '../backtest/metrics';
import type { FundingEvent } from '../lib/costs';
import {
  type TrackingResult,
  comboTracking,
  compareWithResearch,
  xsResearchRunFrom,
} from './shadowTracking';
import { researchRunFrom } from './trendShadowReport';
import {
  type PaperDayRecord,
  PaperPortfolioStore,
} from '../../src/strategies/portfolio/application/PaperPortfolioStore';
import {
  type ComboDayRecord,
  ComboStore,
} from '../../src/strategies/combo-trend-funding/application/ComboTrendFundingShadow';
import { roundFundingTime } from '../../src/strategies/portfolio/domain/Rebalance';

const DAY_MS = 86_400_000;

export type PortfolioKey = 'trend' | 'funding' | 'combo';

export const PORTFOLIO_LABELS: Readonly<Record<PortfolioKey, string>> = {
  trend: 'trend (ens-1d-LS)',
  funding: 'funding (xs-7d-r1d)',
  combo: 'combo (H6)',
};

export type WeeklyStatus = 'SIGUE_AL_BACKTEST' | 'DESVIO' | 'SIN_COMPARAR' | 'SIN_DATOS';

export const STATUS_TEXT: Readonly<Record<WeeklyStatus, string>> = {
  SIGUE_AL_BACKTEST: 'sigue al backtest',
  DESVIO: 'desvío — revisar',
  SIN_COMPARAR: 'sin comparar todavía (faltan datos públicos)',
  SIN_DATOS: 'sin datos',
};

/** One day of any portfolio, normalized for the summary. */
export interface SummaryDay {
  readonly day: string;
  readonly dayOpenMs: number;
  readonly equity: number;
  readonly grossExposure: number;
  readonly netExposure: number;
  /** Funding paid during the day (negative = received), USDT of the portfolio. */
  readonly fundingPaid: number;
  /** Trading costs whose rebalance happened at this day's close (USDT). */
  readonly tradingCosts: number;
}

export function paperSummaryDays(days: readonly PaperDayRecord[]): SummaryDay[] {
  return days.map((d) => ({
    day: d.day,
    dayOpenMs: d.dayOpenMs,
    equity: d.equity,
    grossExposure: d.grossExposure,
    netExposure: d.netExposure,
    fundingPaid: d.fundingPaid,
    tradingCosts: d.execution.fees + d.execution.slippage,
  }));
}

/** Combo days: sleeve costs scaled to the combination plus the reallocation between sleeves. */
export function comboSummaryDays(days: readonly ComboDayRecord[]): SummaryDay[] {
  return days.map((d, i) => ({
    day: d.day,
    dayOpenMs: d.dayOpenMs,
    equity: d.equity,
    grossExposure: d.grossExposure,
    netExposure: d.netExposure,
    fundingPaid: d.fundingPaid,
    tradingCosts: d.tradingCosts + d.rebalanceCost * (i > 0 ? days[i - 1].equity : 0),
  }));
}

export interface IsoWeek {
  readonly id: string;
  readonly fromMs: number;
  /** Open time of the Sunday (last day of the week). */
  readonly toMs: number;
  readonly from: string;
  readonly to: string;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** ISO week (Monday–Sunday, UTC) containing `ms`. */
export function isoWeekOf(ms: number): IsoWeek {
  const day = Math.floor(ms / DAY_MS) * DAY_MS;
  const weekday = (new Date(day).getUTCDay() + 6) % 7; // Monday = 0
  const monday = day - weekday * DAY_MS;
  const thursday = monday + 3 * DAY_MS;
  const year = new Date(thursday).getUTCFullYear();
  const jan4 = Date.UTC(year, 0, 4);
  const week1Monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS;
  const week = Math.round((monday - week1Monday) / (7 * DAY_MS)) + 1;
  return {
    id: `${year}-W${String(week).padStart(2, '0')}`,
    fromMs: monday,
    toMs: monday + 6 * DAY_MS,
    from: iso(monday),
    to: iso(monday + 6 * DAY_MS),
  };
}

/** Parses `YYYY-Www`. */
export function parseIsoWeek(id: string): IsoWeek {
  const match = /^(\d{4})-W(\d{2})$/.exec(id);
  if (!match) throw new Error(`invalid ISO week ${id} (expected YYYY-Www)`);
  const year = Number(match[1]);
  const jan4 = Date.UTC(year, 0, 4);
  const week1Monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS;
  const week = isoWeekOf(week1Monday + (Number(match[2]) - 1) * 7 * DAY_MS);
  if (week.id !== id) throw new Error(`invalid ISO week ${id}`);
  return week;
}

/** Last complete ISO week at `nowMs` (the week before the current one). */
export function lastCompleteWeek(nowMs: number): IsoWeek {
  return isoWeekOf(isoWeekOf(nowMs).fromMs - DAY_MS);
}

export interface PortfolioWeek {
  readonly key: PortfolioKey;
  readonly label: string;
  readonly status: WeeklyStatus;
  readonly statusText: string;
  readonly paperEquityUsdt: number;
  readonly startDay: string | null;
  readonly lastDay: string | null;
  /** Days of the week processed (0–7). */
  readonly weekDays: number;
  readonly weekReturn: number;
  readonly totalReturn: number;
  readonly maxDrawdown: number;
  readonly grossExposure: number;
  readonly netExposure: number;
  readonly weekFundingPaid: number;
  readonly totalFundingPaid: number;
  readonly weekCosts: number;
  readonly totalCosts: number;
  readonly tracking: {
    readonly weekCompared: number;
    readonly weekUncovered: number;
    readonly compared: number;
    readonly uncovered: number;
    readonly divergentDays: readonly string[];
    readonly maxEquityRelDiff: number;
  } | null;
  readonly note?: string;
}

export interface PortfolioInput {
  readonly paperEquityUsdt: number;
  readonly days: readonly SummaryDay[];
  readonly tracking?: TrackingResult;
  readonly note?: string;
}

export function summarizePortfolio(
  key: PortfolioKey,
  week: IsoWeek,
  input: PortfolioInput | undefined,
): PortfolioWeek {
  const empty = (note?: string): PortfolioWeek => ({
    key,
    label: PORTFOLIO_LABELS[key],
    status: 'SIN_DATOS',
    statusText: STATUS_TEXT.SIN_DATOS,
    paperEquityUsdt: input?.paperEquityUsdt ?? Number.NaN,
    startDay: null,
    lastDay: null,
    weekDays: 0,
    weekReturn: Number.NaN,
    totalReturn: Number.NaN,
    maxDrawdown: Number.NaN,
    grossExposure: Number.NaN,
    netExposure: Number.NaN,
    weekFundingPaid: 0,
    totalFundingPaid: 0,
    weekCosts: 0,
    totalCosts: 0,
    tracking: null,
    ...(note ? { note } : {}),
  });
  if (!input) return empty('No está activa o no ha procesado ningún día.');
  const through = input.days.filter((d) => d.dayOpenMs <= week.toMs);
  if (through.length === 0) return empty('Sin días procesados hasta esta semana.');
  const inWeek = through.filter((d) => d.dayOpenMs >= week.fromMs);
  const before = through.filter((d) => d.dayOpenMs < week.fromMs).at(-1);
  const last = through[through.length - 1];
  const baseEquity = before?.equity ?? inWeek[0]?.equity ?? last.equity;
  const sum = (days: readonly SummaryDay[], pick: (d: SummaryDay) => number) =>
    days.reduce((acc, d) => acc + pick(d), 0);
  const dd = drawdownStats(
    through.map((d) => d.day),
    through.map((d) => d.equity),
  );
  let tracking: PortfolioWeek['tracking'] = null;
  let status: WeeklyStatus = 'SIN_COMPARAR';
  if (input.tracking) {
    const t = input.tracking;
    const weekSet = new Set(inWeek.map((d) => d.day));
    const comparedWeek = t.days.filter((d) => weekSet.has(d.day)).length;
    tracking = {
      weekCompared: comparedWeek,
      weekUncovered: t.uncoveredDays.filter((d) => weekSet.has(d)).length,
      compared: t.coveredDays,
      uncovered: t.uncoveredDays.length,
      divergentDays: t.divergentDays.map((d) => d.day),
      maxEquityRelDiff: t.maxEquityRelDiff,
    };
    if (t.divergentDays.length) status = 'DESVIO';
    else if (comparedWeek > 0 || (inWeek.length === 0 && t.coveredDays > 0))
      status = 'SIGUE_AL_BACKTEST';
  }
  return {
    key,
    label: PORTFOLIO_LABELS[key],
    status,
    statusText: STATUS_TEXT[status],
    paperEquityUsdt: input.paperEquityUsdt,
    startDay: through[0].day,
    lastDay: last.day,
    weekDays: inWeek.length,
    weekReturn: last.equity / baseEquity - 1,
    totalReturn: last.equity / input.paperEquityUsdt - 1,
    maxDrawdown: dd.maxDrawdown,
    grossExposure: last.grossExposure,
    netExposure: last.netExposure,
    weekFundingPaid: sum(inWeek, (d) => d.fundingPaid),
    totalFundingPaid: sum(through, (d) => d.fundingPaid),
    weekCosts: sum(inWeek, (d) => d.tradingCosts),
    totalCosts: sum(through, (d) => d.tradingCosts),
    tracking,
    ...(input.note ? { note: input.note } : {}),
  };
}

export interface WeeklySummary {
  readonly week: IsoWeek;
  readonly generatedAt: string;
  readonly portfolios: readonly PortfolioWeek[];
  readonly notes: readonly string[];
}

const pct = (value: number, digits = 2) =>
  Number.isFinite(value)
    ? `${value >= 0 ? '+' : ''}${(value * 100).toFixed(digits).replace('.', ',')} %`
    : 'n/d';
const ddPct = (value: number) =>
  Number.isFinite(value) ? `${(value * 100).toFixed(1).replace('.', ',')} %` : 'n/d';
const usd = (value: number) =>
  Number.isFinite(value) ? `${value.toFixed(2).replace('.', ',')} USDT` : 'n/d';
const times = (value: number) =>
  Number.isFinite(value) ? `${value.toFixed(2).replace('.', ',')}×` : 'n/d';
const signedTimes = (value: number) =>
  Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${times(value)}` : 'n/d';
const fundingText = (value: number) =>
  value === 0 ? '0 USDT' : `${usd(Math.abs(value))} ${value > 0 ? 'pagado' : 'cobrado'}`;

/** Short text (Telegram and the top of the report): one line per portfolio. */
export function formatWeeklyShort(summary: WeeklySummary): string {
  const lines = [
    `📊 Shadow semanal ${summary.week.id} (${summary.week.from} → ${summary.week.to})`,
  ];
  for (const p of summary.portfolios) {
    if (p.status === 'SIN_DATOS') {
      lines.push(`• ${p.label}: sin datos`);
      continue;
    }
    lines.push(
      `• ${p.label}: semana ${pct(p.weekReturn)}, total ${pct(p.totalReturn)}, DD máx ${ddPct(p.maxDrawdown)}, ` +
        `bruta ${times(p.grossExposure)} neta ${signedTimes(p.netExposure)}, funding ${fundingText(p.weekFundingPaid)}, ` +
        `costes ${usd(p.weekCosts)} → ${p.statusText}`,
    );
  }
  return lines.join('\n');
}

export function formatWeeklyMarkdown(summary: WeeklySummary): string {
  const lines: string[] = [
    `# Resumen semanal de los shadow — ${summary.week.id}`,
    '',
    `Semana ISO ${summary.week.id}: del lunes ${summary.week.from} al domingo ${summary.week.to} (UTC). Generado: ${summary.generatedAt}.`,
    '',
    '```text',
    formatWeeklyShort(summary),
    '```',
    '',
    '| Cartera | Estado | Semana | Desde el inicio | DD máx | Exposición bruta / neta | Funding semana (total) | Costes semana (total) | Días semana |',
    '| ------- | ------ | -----: | --------------: | -----: | ----------------------- | ---------------------- | --------------------- | ----------: |',
  ];
  for (const p of summary.portfolios)
    lines.push(
      `| ${p.label} | ${p.statusText} | ${pct(p.weekReturn)} | ${pct(p.totalReturn)}${p.startDay ? ` (desde ${p.startDay})` : ''} | ${ddPct(p.maxDrawdown)} | ${times(p.grossExposure)} / ${signedTimes(p.netExposure)} | ${fundingText(p.weekFundingPaid)} (${fundingText(p.totalFundingPaid)}) | ${usd(p.weekCosts)} (${usd(p.totalCosts)}) | ${p.weekDays} |`,
    );
  lines.push('', '## Seguimiento frente a research', '');
  for (const p of summary.portfolios) {
    const t = p.tracking;
    if (!t) {
      lines.push(`- **${p.label}:** ${p.note ?? 'no comparado.'}`);
      continue;
    }
    lines.push(
      `- **${p.label}:** ${t.compared} días comparados (${t.weekCompared} de esta semana), ` +
        `${t.uncovered} sin datos públicos todavía (${t.weekUncovered} de esta semana); ` +
        `diferencia máxima de equity ${t.maxEquityRelDiff.toExponential(2)}` +
        (t.divergentDays.length
          ? `; **DIVERGENCIA** en ${t.divergentDays.length} día(s), primero ${t.divergentDays[0]}: revisar (RUNBOOK).`
          : '; sin divergencias.') +
        (p.note ? ` ${p.note}` : ''),
    );
  }
  if (summary.notes.length) lines.push('', '## Notas', '', ...summary.notes.map((n) => `- ${n}`));
  lines.push(
    '',
    'Las tres son carteras de papel (sin órdenes). "Sigue al backtest" significa que el bot ' +
      'reproduce el motor de research con los mismos datos; no dice nada de si la estrategia ' +
      'gana. La combinación (H6) solo se evalúa según su pre-registro ' +
      '(docs/research/reports/2026-12-combo-trend-funding-v1-prereg.md), a partir de 26 semanas.',
  );
  return `${lines.join('\n')}\n`;
}

// ─── Assembly from a bot data_dir ──────────────────────────────────────────

export interface BuildWeeklyInput {
  /** The bot's `runtime.data_dir`. */
  readonly dataDir: string;
  readonly week: IsoWeek;
  /** Public data for the research re-runs; undefined = no tracking (`trackingNote` says why). */
  readonly data?: LoadedData;
  readonly trackingNote?: string;
  readonly notes?: readonly string[];
  readonly generatedAt: string;
}

/** Reads the three portfolios from `dataDir`, re-runs research and summarizes the week. */
export function buildWeeklySummary(input: BuildWeeklyInput): WeeklySummary {
  const trendStore = new PaperPortfolioStore(join(input.dataDir, 'trend-ensemble'));
  const fundingStore = new PaperPortfolioStore(join(input.dataDir, 'funding-xs'));
  const comboStore = new ComboStore(join(input.dataDir, 'combo-trend-funding'));
  const trendState = trendStore.loadState();
  const fundingState = fundingStore.loadState();
  const comboState = comboStore.loadState();
  const trendDays = trendState ? trendStore.loadDays(trendState) : [];
  const fundingDays = fundingState ? fundingStore.loadDays(fundingState) : [];
  const comboDays = comboState ? comboStore.loadDays(comboState) : [];

  const data = input.data;
  const fundingThroughMs = data ? researchFundingThroughMs(data) : undefined;
  const trendRun =
    data && trendState
      ? researchRunFrom(
          data,
          trendState.symbols,
          trendState.firstDecisionDayMs,
          trendState.paperEquityUsdt,
        )
      : undefined;
  const fundingRun =
    data && fundingState
      ? xsResearchRunFrom(
          data,
          fundingState.symbols,
          fundingState.firstDecisionDayMs,
          fundingState.paperEquityUsdt,
        )
      : undefined;
  const note = data ? undefined : (input.trackingNote ?? 'Seguimiento omitido.');
  const tol = { equity: 1e-9, weight: 1e-9 };
  const portfolios = [
    summarizePortfolio(
      'trend',
      input.week,
      trendState && {
        paperEquityUsdt: trendState.paperEquityUsdt,
        days: paperSummaryDays(trendDays),
        tracking: trendRun
          ? compareWithResearch(trendDays, trendState.symbols, trendRun, tol, fundingThroughMs)
          : undefined,
        note,
      },
    ),
    summarizePortfolio(
      'funding',
      input.week,
      fundingState && {
        paperEquityUsdt: fundingState.paperEquityUsdt,
        days: paperSummaryDays(fundingDays),
        tracking: fundingRun
          ? compareWithResearch(
              fundingDays,
              fundingState.symbols,
              fundingRun,
              tol,
              fundingThroughMs,
            )
          : undefined,
        note,
      },
    ),
    summarizePortfolio(
      'combo',
      input.week,
      comboState && {
        paperEquityUsdt: comboState.paperEquityUsdt,
        days: comboSummaryDays(comboDays),
        tracking:
          trendRun && fundingRun
            ? comboTracking(
                comboDays,
                trendRun,
                fundingRun,
                comboState.paperEquityUsdt,
                tol,
                fundingThroughMs,
              )
            : undefined,
        note:
          note ??
          (!trendRun || !fundingRun
            ? 'Sin las dos patas en research no se puede recalcular.'
            : undefined),
      },
    ),
  ];
  return { week: input.week, generatedAt: input.generatedAt, portfolios, notes: input.notes ?? [] };
}

/** Earliest "last funding event" over the symbols that have any (research coverage). */
export function researchFundingThroughMs(data: LoadedData): number | undefined {
  let through = Number.POSITIVE_INFINITY;
  for (const events of Object.values(data.funding))
    if (events.length) through = Math.min(through, events[events.length - 1].timeMs);
  return Number.isFinite(through) ? through : undefined;
}

/**
 * Funding only exists as monthly public archives, published days after the month ends. For
 * the current month, the funding events the bot itself cached from the public REST endpoint
 * (`<data_dir>/{trend-ensemble,funding-xs}/market/<SYMBOL>.json`) are appended after the last
 * archived event of each symbol. Returns the data and how many events came from the bot.
 */
export function withBotFunding(
  data: LoadedData,
  dataDir: string,
): { data: LoadedData; added: number } {
  const funding: Record<string, FundingEvent[]> = {};
  let added = 0;
  for (const [symbol, events] of Object.entries(data.funding)) {
    const lastMs = events.length ? roundFundingTime(events[events.length - 1].timeMs) : -Infinity;
    const extra = new Map<number, number>();
    for (const dir of ['trend-ensemble', 'funding-xs']) {
      const file = join(dataDir, dir, 'market', `${symbol}.json`);
      if (!existsSync(file)) continue;
      const cache = JSON.parse(readFileSync(file, 'utf8')) as { funding?: [number, number][] };
      for (const [timeMs, rate] of cache.funding ?? [])
        if (timeMs > lastMs) extra.set(timeMs, rate);
    }
    const appended = [...extra.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([timeMs, rate]) => ({ timeMs, rate }));
    added += appended.length;
    funding[symbol] = [...events, ...appended];
  }
  return { data: { ...data, funding }, added };
}
