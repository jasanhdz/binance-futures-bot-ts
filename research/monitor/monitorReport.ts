/**
 * Report rendering for the candidate monitor: the monthly markdown (Spanish, plain-language
 * summary first), the 5-line Telegram summary, and `history.csv` (one row per as-of month
 * and candidate; re-running a month replaces its rows).
 */
import { ci, markdownTable, num, pct } from '../backtest/report';
import type { CandidateSummary, SeriesWindowSummary, WindowSummary } from './candidates';
import { type Direction, direction } from './criteria';
import { postStudyMonths } from './monitorData';

export interface MonitorReport {
  readonly asOf: string;
  readonly generatedAt: string;
  readonly seeds: number;
  /** Set when the default as-of stepped back because the latest month was not published. */
  readonly steppedBackFrom?: string;
  readonly dailyFallbackMonths: readonly string[];
  readonly candidates: readonly (CandidateSummary & { readonly direction: Direction })[];
  readonly combination: {
    readonly id: string;
    readonly live?: SeriesWindowSummary;
    readonly post?: SeriesWindowSummary;
  };
}

// ---------------------------------------------------------------------------
// history.csv

export const HISTORY_COLUMNS = [
  'as_of',
  'candidate',
  'live_days',
  'live_total_return',
  'live_mean_annual',
  'live_mean_low',
  'live_mean_high',
  'live_sharpe',
  'live_sharpe_low',
  'live_sharpe_high',
  'live_max_drawdown',
  'live_cost_share',
  'live_random_percentile',
  'live_criteria_passed',
  'live_criteria_total',
  'live_all_pass',
  'live_failed',
  'live_months_to_c1',
  'post_days',
  'post_total_return',
  'post_sharpe',
  'post_criteria_passed',
  'direction',
] as const;

export type HistoryRow = Readonly<Record<(typeof HISTORY_COLUMNS)[number], string>>;

const cell = (value: number | undefined | null): string =>
  value === undefined || value === null || !Number.isFinite(value) ? '' : String(value);

export function historyRows(report: MonitorReport): HistoryRow[] {
  const rows: HistoryRow[] = report.candidates.map((c) => ({
    as_of: report.asOf,
    candidate: c.id,
    live_days: cell(c.live.days),
    live_total_return: cell(c.live.totalReturn),
    live_mean_annual: cell(c.live.meanAnnual),
    live_mean_low: cell(c.live.meanLow),
    live_mean_high: cell(c.live.meanHigh),
    live_sharpe: cell(c.live.sharpe),
    live_sharpe_low: cell(c.live.sharpeLow),
    live_sharpe_high: cell(c.live.sharpeHigh),
    live_max_drawdown: cell(c.live.maxDrawdown),
    live_cost_share: cell(c.live.costShare),
    live_random_percentile: cell(c.live.randomPercentile),
    live_criteria_passed: cell(c.live.tally.passed),
    live_criteria_total: cell(c.live.tally.total),
    live_all_pass: String(c.live.tally.allPass),
    live_failed: c.live.tally.failed.join(';'),
    live_months_to_c1: cell(c.live.monthsToC1),
    post_days: cell(c.post?.days ?? 0),
    post_total_return: cell(c.post?.totalReturn),
    post_sharpe: cell(c.post?.sharpe),
    post_criteria_passed: cell(c.post?.tally.passed),
    direction: c.direction,
  }));
  const combo = report.combination;
  if (combo.live) {
    const empty = Object.fromEntries(HISTORY_COLUMNS.map((k) => [k, ''])) as HistoryRow;
    rows.push({
      ...empty,
      as_of: report.asOf,
      candidate: combo.id,
      live_days: cell(combo.live.days),
      live_total_return: cell(combo.live.totalReturn),
      live_mean_annual: cell(combo.live.meanAnnual),
      live_mean_low: cell(combo.live.meanLow),
      live_mean_high: cell(combo.live.meanHigh),
      live_sharpe: cell(combo.live.sharpe),
      live_sharpe_low: cell(combo.live.sharpeLow),
      live_sharpe_high: cell(combo.live.sharpeHigh),
      live_max_drawdown: cell(combo.live.maxDrawdown),
      post_days: cell(combo.post?.days ?? 0),
      post_total_return: cell(combo.post?.totalReturn),
      post_sharpe: cell(combo.post?.sharpe),
      direction: 'informativa',
    });
  }
  return rows;
}

/** Parses `history.csv` (plain fields: no quotes, commas or newlines inside values). */
export function parseHistory(text: string): HistoryRow[] {
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length === 0) return [];
  const header = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const values = line.split(',');
    const row: Record<string, string> = {};
    for (const column of HISTORY_COLUMNS) {
      const index = header.indexOf(column);
      row[column] = index >= 0 ? (values[index] ?? '') : '';
    }
    return row as HistoryRow;
  });
}

/**
 * Inserts the rows of one as-of month into `history.csv`, replacing any rows of that same
 * month (re-running a month is idempotent), sorted by month.
 */
export function upsertHistory(existing: string, rows: readonly HistoryRow[]): string {
  const months = new Set(rows.map((r) => r.as_of));
  const kept = parseHistory(existing).filter((r) => !months.has(r.as_of));
  const all = [...kept, ...rows].sort((a, b) => a.as_of.localeCompare(b.as_of));
  for (const row of all) {
    for (const column of HISTORY_COLUMNS) {
      if (/[",\n]/.test(row[column])) throw new Error(`history value with a separator: ${column}`);
    }
  }
  const lines = [
    HISTORY_COLUMNS.join(','),
    ...all.map((r) => HISTORY_COLUMNS.map((c) => r[c]).join(',')),
  ];
  return `${lines.join('\n')}\n`;
}

/** The latest history row of `candidate` strictly before `asOf`, as direction input. */
export function previousMeasurement(
  history: readonly HistoryRow[],
  candidate: string,
  asOf: string,
): { passed: number; meanLow: number } | undefined {
  const rows = history
    .filter((r) => r.candidate === candidate && r.as_of < asOf)
    .sort((a, b) => a.as_of.localeCompare(b.as_of));
  const last = rows[rows.length - 1];
  if (!last) return undefined;
  return {
    passed: Number(last.live_criteria_passed),
    meanLow: last.live_mean_low === '' ? Number.NaN : Number(last.live_mean_low),
  };
}

export function withDirection(
  summary: CandidateSummary,
  history: readonly HistoryRow[],
  asOf: string,
): CandidateSummary & { direction: Direction } {
  return {
    ...summary,
    direction: direction(
      { passed: summary.live.tally.passed, meanLow: summary.live.meanLow },
      previousMeasurement(history, summary.id, asOf),
    ),
  };
}

// ---------------------------------------------------------------------------
// Text

const signedPct = (value: number, digits = 1) =>
  Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${pct(value, digits)}` : 'n/d';

function monthsToC1Text(months: number | null): string {
  if (months === 0) return 'C1 ya se cumple';
  if (months === null) return 'C1 no puede cumplirse con el Sharpe actual (≤ 0)';
  return `C1 podría cumplirse en ~${months} meses más si el Sharpe se mantiene`;
}

function failedText(summary: WindowSummary): string {
  return summary.tally.failed.length === 0
    ? 'cumple todos'
    : `falla ${summary.tally.failed.join(', ')}`;
}

function decisionText(report: MonitorReport): string {
  const passing = report.candidates.filter((c) => c.live.tally.allPass).map((c) => c.id);
  if (passing.length === 0) {
    return 'ninguna candidata cumple todos los criterios en el OOS vivo: no hay que hacer nada.';
  }
  return (
    `${passing.join(' y ')} cumple todos los criterios en el OOS vivo: ` +
    'requiere una decisión explícita del propietario (etapas 5–6 del protocolo).'
  );
}

/** The 5-line summary (Telegram and top of the report). */
export function summaryLines(report: MonitorReport): string[] {
  const lines = [`Monitor de candidatas congeladas — datos hasta ${report.asOf}`];
  for (const c of report.candidates) {
    lines.push(
      `${c.id}: ${c.direction}. OOS vivo ${signedPct(c.live.totalReturn)}, Sharpe ` +
        `${ci(c.live.sharpe, c.live.sharpeLow, c.live.sharpeHigh)}, ` +
        `criterios ${c.live.tally.passed}/${c.live.tally.total} (${failedText(c.live)}).`,
    );
  }
  const combo = report.combination.live;
  lines.push(
    combo
      ? `Combinación 50/50 (informativa): ${signedPct(combo.totalReturn)}, Sharpe ` +
          `${ci(combo.sharpe, combo.sharpeLow, combo.sharpeHigh)}.`
      : 'Combinación 50/50 (informativa): sin datos.',
  );
  lines.push(`Decisión: ${decisionText(report)}`);
  return lines;
}

function windowColumn(w: WindowSummary | undefined, row: (w: WindowSummary) => string): string {
  return w ? row(w) : '—';
}

function candidateSection(c: MonitorReport['candidates'][number]): string {
  const rows: [string, (w: WindowSummary) => string][] = [
    ['Periodo', (w) => `${w.from} → ${w.to} (${w.days} días)`],
    ['Rendimiento neto total', (w) => signedPct(w.totalReturn)],
    [
      'Rendimiento medio anual [IC 95 %]',
      (w) => ci(w.meanAnnual * 100, w.meanLow * 100, w.meanHigh * 100, 1) + ' %',
    ],
    ['Sharpe [IC 95 %]', (w) => ci(w.sharpe, w.sharpeLow, w.sharpeHigh)],
    ['Drawdown máximo', (w) => pct(w.maxDrawdown)],
    ['Costes', (w) => pct(w.costShare)],
    [
      'Percentil frente al azar',
      (w) =>
        `${num(w.randomPercentile * 100, 1)} (${w.randomSeeds} semillas; mediana azar ${num(w.randomMedianSharpe)})`,
    ],
    ['Criterios cumplidos', (w) => `${w.tally.passed} de ${w.tally.total} (${failedText(w)})`],
  ];
  const metrics = markdownTable(
    ['Métrica', 'OOS vivo', 'Post-estudio (datos nuevos)'],
    rows.map(([label, f]) => [label, windowColumn(c.live, f), windowColumn(c.post, f)]),
  );
  const criteria = markdownTable(
    ['Criterio', 'OOS vivo', 'Post-estudio'],
    c.live.criteria.map((criterion, i) => {
      const post = c.post?.criteria[i];
      const mark = (x: { pass: boolean; value: string }) => `${x.pass ? 'sí' : 'no'} (${x.value})`;
      return [`${criterion.id}: ${criterion.label}`, mark(criterion), post ? mark(post) : '—'];
    }),
  );
  return [
    `## ${c.id} (${c.family})`,
    '',
    `Estado: **${c.direction}**. ${monthsToC1Text(c.live.monthsToC1)}. Costes medidos como ${c.live.costShareDefinition}. Definición congelada en [${c.study.split('/').pop()}](../../../../../${c.study}).`,
    '',
    metrics,
    '',
    criteria,
    '',
  ].join('\n');
}

function comboSection(report: MonitorReport): string {
  const { live, post } = report.combination;
  const col = (w: SeriesWindowSummary | undefined, f: (w: SeriesWindowSummary) => string) =>
    w ? f(w) : '—';
  const rows: [string, (w: SeriesWindowSummary) => string][] = [
    ['Rendimiento neto total', (w) => signedPct(w.totalReturn)],
    [
      'Rendimiento medio anual [IC 95 %]',
      (w) => ci(w.meanAnnual * 100, w.meanLow * 100, w.meanHigh * 100, 1) + ' %',
    ],
    ['Sharpe [IC 95 %]', (w) => ci(w.sharpe, w.sharpeLow, w.sharpeHigh)],
    ['Drawdown máximo', (w) => pct(w.maxDrawdown)],
    ['Correlación diaria entre candidatas', (w) => num(w.correlation)],
  ];
  return [
    '## Combinación 50/50 (informativa, no es una decisión)',
    '',
    'Pesos diarios inversos a la volatilidad de 60 días de cada candidata (sin apalancamiento extra ni coste de rebalanceo entre ambas).',
    '',
    markdownTable(
      ['Métrica', 'OOS vivo', 'Post-estudio'],
      rows.map(([label, f]) => [label, col(live, f), col(post, f)]),
    ),
    '',
  ].join('\n');
}

export function renderMarkdown(report: MonitorReport): string {
  const notes: string[] = [];
  if (report.steppedBackFrom) {
    notes.push(
      `- Los datos de ${report.steppedBackFrom} aún no están publicados en data.binance.vision; este informe usa ${report.asOf}.`,
    );
  }
  if (report.dailyFallbackMonths.length > 0) {
    notes.push(
      `- Velas de ${report.dailyFallbackMonths.join(', ')} tomadas de los ficheros diarios (el mensual aún no estaba publicado).`,
    );
  }
  return [
    `# Monitor de candidatas congeladas — ${report.asOf}`,
    '',
    '> Generado por `npm run research:monitor:candidates`. Las candidatas se ejecutan **exactamente como se congelaron**, sin reajustes. Cómo leerlo: [MONITORING.md](../../../../../docs/research/MONITORING.md).',
    '',
    '## Resumen',
    '',
    ...summaryLines(report)
      .slice(1)
      .map((line) => `- ${line}`),
    '',
    '"OOS vivo" = 2024-01 → mes del informe (el periodo fuera de muestra de los estudios más los datos nuevos); es la ventana que decide. "Post-estudio" = solo los datos posteriores a la congelación (2026-12 en adelante).',
    '',
    `Meses de datos nuevos desde la congelación: **${postStudyMonths(report.asOf).length}**. El estudio de tendencia pide al menos 12 meses nuevos con Sharpe > 0 en esa ventana, además de C1 en el OOS vivo, antes de su v2.`,
    '',
    ...report.candidates.map(candidateSection),
    comboSection(report),
    '## Datos',
    '',
    `- Velas 1h y funding públicos de data.binance.vision hasta ${report.asOf}; IC por bootstrap de bloques de mes (2000 iteraciones, semilla 1); ${report.seeds} semillas aleatorias por candidata (semillas 1–${report.seeds}).`,
    ...notes,
    `- Generado: ${report.generatedAt}.`,
    '',
  ].join('\n');
}
