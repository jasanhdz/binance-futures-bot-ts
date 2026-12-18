/**
 * The single startup notice (alerts channel): who started, where, which version/config,
 * the account and one short section per ENABLED strategy. Spanish, es-ES numbers.
 *
 *   🟢 Berzerker iniciado
 *   Entorno MAINNET · modo SHADOW (sin órdenes)
 *   Versión c3da1cf · config config/mainnet.yaml ← config/base.yaml · sha256 1a2b3c4d5e6f
 *   Host vps-1 · cuenta sin llaves (solo datos públicos)
 *
 *   📈 Tendencia (ens-1d-LS) · shadow
 *   Capital papel 10.000,00 USDT · 12 símbolos · último día 2026-12-16 · exposición bruta 1,00×
 *
 * The paper equity of a keyless shadow (`execution.shadow_paper_equity_usdt`) is not a
 * wallet and is never shown as one. Plain text: TelegramAdapter owns HTML escaping. No
 * secrets reach this builder (only names, modes, hashes and public numbers).
 */
import type { OpenPositionSummary } from '../exchange/Exchange';
import { esDuration, esNumber, esPct, esSigned, esTimes, esUsdt } from '../shared/spanishFormat';
import { PORTFOLIO_SUMMARY_TITLES, type PortfolioSummaryKind } from './PortfolioSummaryMessage';

export type StartupAccountView =
  | { readonly keyless: true }
  | {
      readonly keyless: false;
      readonly walletBalance?: number;
      readonly equityTotal?: number;
      readonly availableBalance?: number;
    };

/** Daily portfolio section: present only when the portfolio is enabled (mode not off). */
export interface StartupPortfolioSection {
  readonly kind: PortfolioSummaryKind;
  readonly mode: string;
  /** Frozen candidate / pre-registered definition (`ens-1d-LS`, `combo-trend-funding-v1`). */
  readonly definitionId: string;
  readonly paperEquityUsdt: number;
  /** Current paper equity (null before the first processed day). */
  readonly equityUsdt: number | null;
  /** Universe size (paper books; absent for the combo). */
  readonly symbols?: number;
  /** Pre-registered start day (combo). */
  readonly startDay?: string;
  readonly lastProcessedDay: string | null;
  readonly grossExposure: number | null;
  readonly disabledReason?: string | null;
  /** Trend live book (testnet only). */
  readonly live?: {
    readonly environment: string;
    readonly capitalUsdt: number;
    readonly leverage: number;
    readonly maxDrawdownPct: number;
    readonly testRebalanceEveryMs?: number;
  };
}

export interface StartupNoticeInput {
  /** `bot.name` (display only). */
  readonly botName: string;
  /** Time since the previous boot recorded in boot-history.json; absent = first boot. */
  readonly previousBootAgoMs?: number;
  readonly environment: string;
  readonly mode: string;
  /** Build label (`<12-hex>[-dirty]` or `unknown`). */
  readonly commit: string;
  readonly configPath: string;
  /** Files the config extends, nearest first. */
  readonly configExtends: readonly string[];
  readonly configHash: string;
  readonly host: string;
  readonly testnetFaults: readonly string[];
  readonly account: StartupAccountView;
  readonly portfolios: readonly StartupPortfolioSection[];
  /**
   * Open positions of the account that no bot strategy manages (anything outside the trend
   * live book). The bot neither adopts nor protects them: the notice says so.
   */
  readonly externalPositions: readonly OpenPositionSummary[];
}

const MODE_TEXT: Readonly<Record<string, string>> = {
  live: 'LIVE (órdenes reales)',
  shadow: 'SHADOW (sin órdenes)',
  off: 'OFF (sin estrategias)',
};

export function displayBotName(name: string): string {
  const trimmed = name.trim() || 'berzerker';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** `c3da1cf4f6b0-dirty` → `c3da1cf-dirty`; `unknown` → `desconocida`. */
export function shortVersion(commit: string): string {
  if (commit === 'unknown') return 'desconocida';
  return commit.replace(/^([0-9a-f]{7})[0-9a-f]*/, '$1');
}

export function formatStartupNotice(input: StartupNoticeInput): string {
  const restarted = input.previousBootAgoMs !== undefined;
  const header = restarted
    ? `🔄 ${displayBotName(input.botName)} reiniciado (arranque anterior hace ${esDuration(input.previousBootAgoMs ?? 0)})`
    : `🟢 ${displayBotName(input.botName)} iniciado`;
  const faults = input.testnetFaults.length
    ? [`⚠️ FALLOS DE TESTNET INYECTADOS: ${input.testnetFaults.join(', ')} (deliberados)`]
    : [];
  const chain = [input.configPath, ...input.configExtends].join(' ← ');
  const head = [
    header,
    ...faults,
    `Entorno ${input.environment.toUpperCase()} · modo ${MODE_TEXT[input.mode] ?? input.mode.toUpperCase()}`,
    `Versión ${shortVersion(input.commit)} · config ${chain} · sha256 ${input.configHash.slice(0, 12)}`,
    `Host ${input.host} · ${accountText(input.account)}`,
  ].join('\n');

  const sections = input.portfolios.map(portfolioSection);
  const strategies = sections.length ? sections : ['Sin estrategias activas'];
  const external = input.externalPositions.length
    ? [externalPositionsSection(input.externalPositions)]
    : [];
  return [head, ...strategies, ...external].join('\n\n');
}

function accountText(account: StartupAccountView): string {
  if (account.keyless) return 'cuenta sin llaves (solo datos públicos)';
  return (
    `cuenta: wallet ${esUsdt(account.walletBalance ?? Number.NaN)} · ` +
    `equity ${esUsdt(account.equityTotal ?? Number.NaN)} · ` +
    `disponible ${esUsdt(account.availableBalance ?? Number.NaN)}`
  );
}

function externalPositionsSection(positions: readonly OpenPositionSummary[]): string {
  const list = positions
    .map(
      (position) =>
        `${position.symbol} ${esSigned(position.quantity, 4)}` +
        (position.positionSide === 'BOTH' ? '' : ` (${position.positionSide})`),
    )
    .join(' · ');
  return [
    `⚠️ Posiciones externas (${positions.length}): el bot no las gestiona ni les pone stop`,
    list,
  ].join('\n');
}

function portfolioSection(section: StartupPortfolioSection): string {
  const title = PORTFOLIO_SUMMARY_TITLES[section.kind];
  const capital =
    section.equityUsdt === null || section.equityUsdt === section.paperEquityUsdt
      ? `Capital papel ${esUsdt(section.paperEquityUsdt)}`
      : `Capital papel ${esUsdt(section.equityUsdt)} (inicial ${esNumber(section.paperEquityUsdt)})`;
  const parts = [
    capital,
    ...(section.symbols === undefined ? [] : [`${section.symbols} símbolos`]),
    ...(section.startDay ? [`desde ${section.startDay}`] : []),
    `último día ${section.lastProcessedDay ?? 'pendiente'}`,
    ...(section.grossExposure === null
      ? []
      : [`exposición bruta ${esTimes(section.grossExposure)}`]),
  ];
  const lines = [
    `${title.icon} ${title.label} (${section.definitionId}) · ${section.mode}`,
    parts.join(' · '),
  ];
  if (section.live)
    lines.push(
      `Live ${section.live.environment.toUpperCase()}: ${esUsdt(section.live.capitalUsdt)} asignados · ` +
        `aislado ${section.live.leverage}× · kill switch ${esPct(section.live.maxDrawdownPct, 0)} DD` +
        (section.live.testRebalanceEveryMs
          ? ` · CICLO DE PRUEBA cada ${esDuration(section.live.testRebalanceEveryMs)}`
          : ''),
    );
  if (section.disabledReason) lines.push(`⚠️ Desactivada: ${section.disabledReason}`);
  return lines.join('\n');
}
