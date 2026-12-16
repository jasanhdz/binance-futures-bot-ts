import { Side } from '../../core/types';
import type { StartupIdentity } from '../runtime/StartupIdentity';

export interface AccountMessageInput {
  walletBalance?: number;
  equityTotal?: number;
  availableBalance?: number;
}

export interface PositionMessageInput {
  symbol: string;
  side: Side;
  strategy?: string;
  size?: number;
  margin?: number;
  leverage?: number;
  roi?: number;
  pnl?: number;
  durationHours?: number;
  tpPrice?: number;
  slPrice?: number;
  tpRoe?: number;
  slRoe?: number;
  baseAsset?: string;
}

export interface StartupMessageInput {
  identity?: StartupIdentity;
  microBurst?: { enabled: boolean; mode: string };
  mode: {
    tradingMode: string;
    liveEnabled: boolean;
    strategy: string;
    shortsEnabled: boolean;
    activeSymbols: string[];
  };
  account: AccountMessageInput;
  config: {
    leverage: number;
    maxHoldHours: number;
    trailingEnabled: boolean;
    trailingActivationRoe?: number;
    trailingCallbackRoe?: number;
    stopRoe?: number;
    takeProfitRoe?: number;
    maxTradesPerDay?: number;
    dailyLossStopPct?: number;
    requireBrackets?: boolean;
  };
  activePositions: PositionMessageInput[];
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatUsd(value?: number, suffix = true): string {
  return finiteNumber(value) ? `$${value.toFixed(2)}${suffix ? ' USDT' : ''}` : 'N/D';
}

function formatPrice(value?: number): string {
  return finiteNumber(value)
    ? `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : 'N/D';
}

function formatNumber(value?: number, digits = 3): string {
  return finiteNumber(value) ? value.toFixed(digits) : 'N/D';
}

function formatPct(value?: number, signed = false): string {
  if (!finiteNumber(value)) return 'N/D';
  const pct = value * 100;
  return `${signed && pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

function formatBool(value?: boolean): string {
  return value ? 'Sí' : 'No';
}

function formatStartupMode(value: string): string {
  return value.replace(/_/g, '-');
}

function baseAssetFromSymbol(symbol: string): string {
  const upper = symbol.toUpperCase();
  const quote = ['USDT', 'USDC', 'BUSD', 'FDUSD', 'USD'].find((asset) => upper.endsWith(asset));
  return quote ? upper.slice(0, -quote.length) : upper;
}

function formatPnl(value?: number): string {
  if (!finiteNumber(value)) return 'N/D';
  return value >= 0 ? `+$${value.toFixed(2)}` : `-$${Math.abs(value).toFixed(2)}`;
}

function formatStartupAccount(input: AccountMessageInput): string {
  return `💰 Wallet ${formatUsd(input.walletBalance, false)} | Equity ${formatUsd(input.equityTotal, false)} | Disp. ${formatUsd(input.availableBalance, false)}`;
}

function formatCompactSymbols(symbols: string[]): string {
  const compact = symbols.map(baseAssetFromSymbol).join(' ');
  return `🎯 Símbolos activos (${symbols.length})\n${compact || 'N/D'}`;
}

function formatStartupPositions(input: { activePositions: PositionMessageInput[] }): string {
  if (input.activePositions.length === 0) {
    return `💼 Posiciones\nNinguna`;
  }

  return input.activePositions
    .map((position) => {
      const baseAsset = position.baseAsset ?? baseAssetFromSymbol(position.symbol);
      const sideIcon = position.side === 'LONG' ? '📈' : '📉';
      return [
        `💼 ${position.symbol} ${position.side} ${sideIcon}`,
        `Strategy ${position.strategy ?? 'N/D'} | Lev ${finiteNumber(position.leverage) ? `${position.leverage}x` : 'N/D'}`,
        `ROI ${formatPct(position.roi, true)} | PnL ${formatPnl(position.pnl)} | ${finiteNumber(position.durationHours) ? `${position.durationHours.toFixed(1)}h` : 'N/D'}`,
        `Size ${formatNumber(position.size)} ${baseAsset} | Margin ${formatUsd(position.margin, false)}`,
        `TP ${formatPrice(position.tpPrice)} | SL ${formatPrice(position.slPrice)}`,
      ].join('\n');
    })
    .join('\n\n');
}

export function formatAccountMessage(input: AccountMessageInput): string {
  return (
    `💰 **Cuenta**\n` +
    `👛 Wallet: **${formatUsd(input.walletBalance)}**\n` +
    `🏦 Equity total: **${formatUsd(input.equityTotal)}**\n` +
    `💵 Disponible: **${formatUsd(input.availableBalance)}**`
  );
}

export function formatPositionsMessage(input: { activePositions: PositionMessageInput[] }): string {
  if (input.activePositions.length === 0) {
    return `💼 **Posiciones activas**\n🟢 **Ninguna**`;
  }

  const title =
    input.activePositions.length === 1 ? '💼 **Posición activa**' : '💼 **Posiciones activas**';
  const positions = input.activePositions
    .map((position) => {
      const baseAsset = position.baseAsset ?? baseAssetFromSymbol(position.symbol);
      const header = `**${position.symbol}** | ${position.side === 'LONG' ? '📈 **LONG**' : '📉 **SHORT**'}`;
      const body = [
        `📦 Tamaño: **${formatNumber(position.size)} ${baseAsset}**`,
        `💳 Margen: **${formatUsd(position.margin)}**`,
        `📊 ROI: **${formatPct(position.roi)}**`,
        `💸 PnL: **${formatPnl(position.pnl)}**`,
        `⏱️ Duración: **${finiteNumber(position.durationHours) ? `${position.durationHours.toFixed(1)} horas` : 'N/D'}**`,
        '',
        `🛡️ **Brackets**`,
        `🎯 TP: **${formatPrice(position.tpPrice)}** (${formatPct(position.tpRoe, true)} ROE)`,
        `🛑 SL: **${formatPrice(position.slPrice)}** (${formatPct(position.slRoe, true)} ROE)`,
      ].join('\n');
      return `${header}\n${body}`;
    })
    .join('\n\n');
  return `${title}\n${positions}`;
}

export function formatConfigMessage(input: StartupMessageInput['config']): string {
  const trailing = input.trailingEnabled
    ? `ON desde ${formatPct(input.trailingActivationRoe, true)} ROE`
    : 'OFF';

  return (
    `⚙️ **Configuración**\n` +
    `⚖️ Leverage: **${finiteNumber(input.leverage) ? input.leverage : 'N/D'}x**\n` +
    `⏳ Max hold: **${finiteNumber(input.maxHoldHours) ? input.maxHoldHours.toFixed(1) : 'N/D'} horas**\n` +
    `🛡️ Trailing: **${trailing}**\n` +
    `↩️ Callback: **${formatPct(input.trailingCallbackRoe)} ROE**\n` +
    `🛑 SL: **${formatPct(input.stopRoe, true)} ROE**\n` +
    `🎯 TP: **${formatPct(input.takeProfitRoe, true)} ROE**\n` +
    `📆 Max trades/día: **${finiteNumber(input.maxTradesPerDay) ? input.maxTradesPerDay : 'N/D'}**\n` +
    `🚨 Daily loss stop: **${formatPct(input.dailyLossStopPct)}**\n` +
    `🧷 Brackets required: **${formatBool(input.requireBrackets)}**`
  );
}

export function formatStartupMessage(input: StartupMessageInput): string {
  const microActive = input.microBurst?.enabled === true && input.microBurst.mode !== 'OFF';
  const active = [microActive && `MICRO_BURST (${input.microBurst?.mode})`].filter(Boolean);
  // Plain text: TelegramAdapter owns HTML escaping for all messages.
  const identity = input.identity;

  return [
    'Startup configuration',
    identity &&
      `OS: ${identity.platform} ${identity.release}\nUser: ${identity.user}\nHost: ${identity.hostname}`,
    active.length
      ? `Configured entry strategies: ${active.join(', ')}`
      : 'No configured entry strategies',
    formatCompactSymbols(input.mode.activeSymbols),
    formatStartupAccount(input.account),
    formatStartupPositions({ activePositions: input.activePositions }),
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n\n');
}
