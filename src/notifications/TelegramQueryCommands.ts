/**
 * Read-only Telegram queries of the alerts bot: /status, /portfolio, /pnl, /health and
 * /alerts. Strategy-agnostic: the portfolios come as `PortfolioQueryResult`s (whatever daily
 * portfolios are enabled), health and alerts from the same sources as `GET /ready` and the
 * AlertMonitor, plus the server monitor's state file.
 *
 * Replies are Telegram HTML: every dynamic value goes through `escapeTelegramHtml`. Spanish
 * texts, es-ES numbers (`src/shared/spanishFormat.ts`), aligned blocks in `<pre>`.
 */
import {
  esDuration,
  esFunding,
  esNumber,
  esPct,
  esSigned,
  esSignedPct,
  esSignedTimes,
  esTimes,
  esUsdt,
} from '../shared/spanishFormat';
import type { PortfolioQueryResult, PortfolioQueryView } from './PortfolioQueryView';
import { PORTFOLIO_SUMMARY_TITLES, type PortfolioSummaryKind } from './PortfolioSummaryMessage';
import type { TelegramCommandSpec, TelegramHtmlReply } from './TelegramCommandTypes';
import { escapeTelegramHtml as esc } from './TelegramHtml';
import type { ServerMonitorView } from '../observability/ServerMonitorStatus';

export type { ServerAlertView, ServerMonitorView } from '../observability/ServerMonitorStatus';

export interface StatusQueryView {
  readonly environment: string;
  readonly mode: string;
  /** Build label (short commit, `-dirty`). */
  readonly version: string;
  readonly startedAtMs: number;
  /** BotRuntime status (RUNNING, STARTING, FAILED...). */
  readonly runtimeStatus: string;
  /** `/ready` verdict; null when it could not be evaluated. */
  readonly ready: boolean | null;
  /** Enabled strategies and their effective mode. */
  readonly strategies: readonly { readonly name: string; readonly mode: string }[];
}

export interface BotAlertView {
  readonly key: string;
  readonly message: string;
  readonly sinceMs: number;
}

export interface ReadinessCheckView {
  readonly name: string;
  readonly ok: boolean;
  readonly reason?: string;
}

export interface ReadinessView {
  readonly ready: boolean;
  readonly checks: readonly ReadinessCheckView[];
}

export interface TelegramQuerySources {
  status(): Promise<StatusQueryView>;
  readiness(): Promise<ReadinessView>;
  /** Enabled daily portfolios, in display order. */
  portfolios(): readonly PortfolioQueryResult[];
  botAlerts(): readonly BotAlertView[];
  serverMonitor(): ServerMonitorView;
}

/** The server monitor writes its state every minute; older than this = not running. */
export const SERVER_MONITOR_STALE_MS = 10 * 60_000;
const MAX_ALERTS_PER_SECTION = 10;

const html = (lines: readonly string[]): TelegramHtmlReply => ({ html: lines.join('\n') });

function title(kind: PortfolioSummaryKind, mode: string): string {
  const { icon, label } = PORTFOLIO_SUMMARY_TITLES[kind];
  return `<b>${icon} ${esc(label)}</b> (${esc(mode)})`;
}

function since(nowMs: number, sinceMs: number): string {
  const at = new Date(sinceMs).toISOString();
  return `desde hace ${esDuration(nowMs - sinceMs)} (${at.slice(8, 10)}/${at.slice(5, 7)} ${at.slice(11, 16)} UTC)`;
}

const KIND_ALIASES: Readonly<Record<string, PortfolioSummaryKind>> = {
  trend: 'trend',
  tendencia: 'trend',
  'trend-ensemble': 'trend',
  funding: 'funding',
  'funding-xs': 'funding',
  combo: 'combo',
  h6: 'combo',
  'combo-trend-funding': 'combo',
};

/** `undefined` = all; `null` = not a portfolio name. */
export function parsePortfolioArg(
  arg: string | undefined,
): PortfolioSummaryKind | undefined | null {
  if (arg === undefined || arg === '') return undefined;
  return KIND_ALIASES[arg.toLowerCase()] ?? null;
}

function selectPortfolios(
  results: readonly PortfolioQueryResult[],
  arg: string | undefined,
  usage: string,
): readonly PortfolioQueryResult[] | TelegramHtmlReply {
  const kind = parsePortfolioArg(arg);
  if (kind === null) return html([`Uso: <code>${esc(usage)}</code>`]);
  if (results.length === 0) return html(['No hay carteras activas en esta configuración.']);
  if (kind === undefined) return results;
  const selected = results.filter((result) => result.kind === kind);
  if (selected.length === 0)
    return html([
      `La cartera ${esc(PORTFOLIO_SUMMARY_TITLES[kind].label)} no está activa en esta configuración.`,
    ]);
  return selected;
}

function unavailable(result: PortfolioQueryResult): string | undefined {
  return 'unavailable' in result
    ? `${title(result.kind, 'shadow')}\n${esc(result.unavailable)}`
    : undefined;
}

/** Aligned `label  value` rows for a `<pre>` block (escaped). */
function rows(entries: readonly (readonly [string, string])[]): string {
  const width = Math.max(...entries.map(([label]) => label.length));
  return `<pre>${entries.map(([label, value]) => esc(`${label.padEnd(width)}  ${value}`)).join('\n')}</pre>`;
}

function weightLabel(kind: PortfolioSummaryKind, key: string): string {
  if (kind === 'combo') return key === 'trend' ? 'Tendencia' : key === 'funding' ? 'Funding' : key;
  return key.replace(/USDT$/, '');
}

export function formatPortfolioWeights(view: PortfolioQueryView): string {
  const weights = Object.entries(view.weights)
    .filter(([, weight]) => Number.isFinite(weight) && Math.abs(weight) >= 0.0005)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const head = [
    `${title(view.kind, view.mode)} · ${esc(view.lastDay)}`,
    `Exposición bruta ${esTimes(view.grossExposure)} · neta ${esSignedTimes(view.netExposure)}`,
  ];
  if (weights.length === 0) return [...head, 'Pesos: sin posiciones'].join('\n');
  return [
    ...head,
    rows(
      weights.map(([key, weight]) => [
        weightLabel(view.kind, key),
        view.kind === 'combo' ? esPct(weight, 1) : `${esSigned(weight * 100, 1)} %`,
      ]),
    ),
  ].join('\n');
}

export function formatPortfolioPnl(view: PortfolioQueryView): string {
  const origin =
    view.kind === 'combo' ? `desde su inicio ${view.startDay}` : `desde ${view.startDay}`;
  const pnl = (value: number, ret: number) => `${esSigned(value)} USDT  ${esSignedPct(ret)}`;
  return [
    `${title(view.kind, view.mode)} · ${esc(origin)} · ${view.days} ${view.days === 1 ? 'día' : 'días'}`,
    rows([
      ['Capital', `${esUsdt(view.equity)} (inicial ${esNumber(view.startEquity)})`],
      [`Día ${view.lastDay.slice(5)}`, pnl(view.dayPnl, view.dayReturn)],
      ['Semana (7 d)', pnl(view.weekPnl, view.weekReturn)],
      ['Total', pnl(view.totalPnl, view.totalReturn)],
      ['DD máx', `${esPct(Math.abs(view.maxDrawdown))} (actual ${esPct(Math.abs(view.drawdown))})`],
      ['Costes', esUsdt(view.costsUsdt)],
      ['Funding', esFunding(view.fundingPaidUsdt)],
    ]),
  ].join('\n');
}

export function formatStatus(
  status: StatusQueryView,
  botAlerts: number,
  server: ServerMonitorView,
  nowMs: number,
): TelegramHtmlReply {
  const ready = status.ready === null ? 'n/d' : status.ready ? '✅ sí' : '❌ no';
  const serverAlerts =
    server.status === 'ok' ? `${server.alerts.length} del servidor` : 'servidor sin datos';
  const strategies = status.strategies.length
    ? status.strategies.map((s) => `${esc(s.name)} <code>${esc(s.mode)}</code>`).join(' · ')
    : 'ninguna';
  return html([
    '<b>📡 Estado</b>',
    `Entorno <code>${esc(status.environment)}</code> · modo <code>${esc(status.mode)}</code>`,
    `Versión <code>${esc(status.version)}</code>`,
    `En marcha desde hace ${esDuration(nowMs - status.startedAtMs)} (${esc(status.runtimeStatus)})`,
    `Ready: ${ready}`,
    `Avisos activos: ${botAlerts} del bot · ${serverAlerts}`,
    `Estrategias: ${strategies}`,
  ]);
}

function serverLine(server: ServerMonitorView, nowMs: number): string {
  switch (server.status) {
    case 'disabled':
      return 'Servidor: monitor no configurado (<code>telegram.server_monitor_state_file</code>)';
    case 'missing':
      return 'Servidor: sin datos (el monitor del servidor no ha escrito su estado)';
    case 'unreadable':
      return 'Servidor: ⚠️ estado del monitor ilegible';
    case 'ok': {
      const age = nowMs - server.updatedAtMs;
      const stale =
        age > SERVER_MONITOR_STALE_MS
          ? `\n⚠️ El monitor del servidor no se actualiza desde hace ${esDuration(age)}`
          : '';
      const verdict = server.alerts.length
        ? `⚠️ ${server.alerts.length} ${server.alerts.length === 1 ? 'aviso activo' : 'avisos activos'} (ver /alerts)`
        : '✅ sin avisos';
      return `Servidor: ${verdict} · monitor actualizado hace ${esDuration(age)}${stale}`;
    }
  }
}

export function formatHealth(
  readiness: ReadinessView | null,
  server: ServerMonitorView,
  nowMs: number,
): TelegramHtmlReply {
  const bot = readiness
    ? [
        `Bot: ${readiness.ready ? '✅ listo' : '❌ no listo'} (/ready)`,
        rows(
          readiness.checks.map((check) => [
            `${check.ok ? '✅' : '❌'} ${check.name}`,
            check.ok ? '' : (check.reason ?? ''),
          ]),
        ).replace(/ +(\n|<\/pre>)/g, '$1'),
      ]
    : ['Bot: ⚠️ /ready no disponible'];
  return html(['<b>🩺 Salud</b>', ...bot, serverLine(server, nowMs)]);
}

function alertSection<T>(
  heading: string,
  alerts: readonly T[],
  render: (alert: T) => string,
): string[] {
  if (alerts.length === 0) return [`<b>${heading}</b>: ninguno ✅`];
  const shown = alerts.slice(0, MAX_ALERTS_PER_SECTION).map(render);
  const more = alerts.length - shown.length;
  return [`<b>${heading}</b>`, ...shown, ...(more > 0 ? [`… y ${more} más`] : [])];
}

export function formatAlerts(
  bot: readonly BotAlertView[],
  server: ServerMonitorView,
  nowMs: number,
): TelegramHtmlReply {
  const sorted = <T extends { sinceMs: number }>(alerts: readonly T[]) =>
    [...alerts].sort((a, b) => a.sinceMs - b.sinceMs);
  const serverPart =
    server.status === 'ok'
      ? alertSection('Servidor', sorted(server.alerts), (alert) =>
          [
            `• <b>${esc(alert.title)}</b> — ${since(nowMs, alert.sinceMs)}`,
            `  ${esc(alert.message)}`,
          ].join('\n'),
        )
      : [serverLine(server, nowMs)];
  return html([
    '<b>🚨 Avisos activos</b>',
    ...alertSection('Bot', sorted(bot), (alert) =>
      [
        `• <code>${esc(alert.key)}</code> — ${since(nowMs, alert.sinceMs)}`,
        `  ${esc(alert.message)}`,
      ].join('\n'),
    ),
    ...serverPart,
  ]);
}

/** The five read-only queries (registered next to /help and the actions). */
export function queryCommandSpecs(
  sources: TelegramQuerySources,
  now: () => number = Date.now,
): TelegramCommandSpec[] {
  const readiness = async (): Promise<ReadinessView | null> => {
    try {
      return await sources.readiness();
    } catch {
      return null;
    }
  };
  return [
    {
      name: 'status',
      kind: 'query',
      summary: 'entorno, modo, versión, uptime, ready y avisos activos',
      run: async () =>
        formatStatus(
          { ...(await sources.status()), ready: (await readiness())?.ready ?? null },
          sources.botAlerts().length,
          sources.serverMonitor(),
          now(),
        ),
    },
    {
      name: 'portfolio',
      kind: 'query',
      usage: '[trend|funding|combo]',
      summary: 'pesos actuales y exposición bruta/neta por cartera',
      run: ({ args }) => {
        const selected = selectPortfolios(
          sources.portfolios(),
          args[0],
          '/portfolio [trend|funding|combo]',
        );
        if (!Array.isArray(selected)) return selected as TelegramHtmlReply;
        return {
          html: selected
            .map(
              (result) =>
                unavailable(result) ??
                formatPortfolioWeights((result as { view: PortfolioQueryView }).view),
            )
            .join('\n\n'),
        };
      },
    },
    {
      name: 'pnl',
      kind: 'query',
      usage: '[trend|funding|combo]',
      summary: 'capital papel, PnL día/semana/total, DD máx, costes y funding',
      run: ({ args }) => {
        const selected = selectPortfolios(
          sources.portfolios(),
          args[0],
          '/pnl [trend|funding|combo]',
        );
        if (!Array.isArray(selected)) return selected as TelegramHtmlReply;
        return {
          html: selected
            .map(
              (result) =>
                unavailable(result) ??
                formatPortfolioPnl((result as { view: PortfolioQueryView }).view),
            )
            .join('\n\n'),
        };
      },
    },
    {
      name: 'health',
      kind: 'query',
      summary: 'resumen de /ready y salud del servidor',
      run: async () => formatHealth(await readiness(), sources.serverMonitor(), now()),
    },
    {
      name: 'alerts',
      kind: 'query',
      summary: 'avisos activos del bot y del servidor, con desde cuándo',
      run: () => formatAlerts(sources.botAlerts(), sources.serverMonitor(), now()),
    },
  ];
}
