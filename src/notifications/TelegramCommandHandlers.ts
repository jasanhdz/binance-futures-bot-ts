import { type Side } from '../shared/types';
import {
  type AccountMessageInput,
  type PositionMessageInput,
  formatAccountMessage,
  formatConfigMessage,
  formatPositionsMessage,
} from './StatusMessageFormatter';
import type { RiskConfig } from '../config/views';
import type { ProtectionConfig } from '../positions/ProtectionConfig';
import {
  type TelegramCommandHandlerDeps,
  type TelegramCommandHandlersPort,
} from './TelegramCommandTypes';

type CloseOrder = {
  type: 'STOP_MARKET' | 'STOP' | 'TAKE_PROFIT_MARKET' | 'TAKE_PROFIT';
  stopPrice: number;
};

type TradeStatusDetails = {
  symbol: string;
  side: Side;
  entryPrice?: number;
  markPrice?: number;
  quantity?: number;
  margin?: number;
  leverage?: number;
  currentRoe?: number;
  currentPnl?: number;
  durationHours?: number;
  tradeId?: string;
  mode?: string;
  peakRoe?: number;
  lowestRoe?: number;
  breakEvenArmed: boolean;
  breakEvenExecuted: boolean;
  lastBreakEvenStop?: number;
  lastStopPrice?: number;
  lastTrailStop?: number;
  trailingActive: boolean;
  trailingActivationRoe?: number;
  slPrice?: number;
  tpPrice?: number;
  hasSL: boolean;
  hasTP: boolean;
};

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatPct(value?: number, signed = false): string {
  if (!finiteNumber(value)) return 'N/D';
  const pct = value * 100;
  return `${signed && pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

function formatUsd(value?: number): string {
  if (!finiteNumber(value)) return 'N/D';
  return value >= 0 ? `$${value.toFixed(2)} USDT` : `-$${Math.abs(value).toFixed(2)} USDT`;
}

function formatPrice(value?: number): string {
  return finiteNumber(value)
    ? `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : 'N/D';
}

function formatTradePrice(value?: number): string {
  if (!finiteNumber(value)) return 'N/D';
  const abs = Math.abs(value);
  const digits = abs < 1 ? 6 : abs < 10 ? 4 : abs < 100 ? 3 : 2;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function formatNumber(value?: number, digits = 3): string {
  return finiteNumber(value) ? value.toFixed(digits) : 'N/D';
}

function boolText(value?: boolean): string {
  return value ? 'Sí' : 'No';
}

function baseAssetFromSymbol(symbol: string): string {
  const upper = symbol.toUpperCase();
  const quote = ['USDT', 'USDC', 'BUSD', 'FDUSD', 'USD'].find((asset) => upper.endsWith(asset));
  return quote ? upper.slice(0, -quote.length) : upper;
}

function calculateRoe(
  side: Side,
  entryPrice: number,
  markPrice: number,
  leverage: number,
): number | undefined {
  if (entryPrice <= 0 || leverage <= 0 || !Number.isFinite(markPrice)) return undefined;
  return side === 'SHORT'
    ? ((entryPrice - markPrice) / entryPrice) * leverage
    : ((markPrice - entryPrice) / entryPrice) * leverage;
}

function pnlFromRoe(margin: number | undefined, roe: number | undefined): number | undefined {
  if (!finiteNumber(margin) || !finiteNumber(roe)) return undefined;
  return margin * roe;
}

function formatDurationHours(value?: number): string {
  if (!finiteNumber(value)) return 'N/D';
  if (value < 1) return `${Math.max(0, value * 60).toFixed(0)}m`;
  return `${value.toFixed(2)}h`;
}

export class TelegramCommandHandlers implements TelegramCommandHandlersPort {
  constructor(private readonly deps: TelegramCommandHandlerDeps) {}

  handleHelp(): string {
    return (
      `🤖 **TELEGRAM COMMANDS**\n\n` +
      `🧭 /help - Mostrar comandos\n` +
      `📡 /status - Estado del bot\n` +
      `💰 /account - Cuenta y balances\n` +
      `💼 /positions - Posiciones activas\n` +
      `📌 /trade ETHUSDT - Detalle de operación activa\n` +
      `📋 /trades - Resumen de operaciones activas\n` +
      `⚙️ /config - Configuración efectiva\n` +
      `🛡️ /risk - Riesgo y límites\n` +
      `🧷 /brackets - Estado de brackets\n` +
      `♻️ /reset_risk <motivo> - Liberar el halt por pérdidas consecutivas (usuarios autorizados)\n\n` +
      `🔒 Todo lo demás es **solo lectura**.`
    );
  }

  async handleStatus(): Promise<string> {
    const runtime = this.runtime();
    const symbols = this.getActiveSymbols();
    const positions = await this.readActivePositions();
    const micro = runtime.microBurst;

    return (
      `📡 **Status**\n\n` +
      `🤖 Bot: **online**\n` +
      `💓 Running: **${boolText(runtime.isRunning)}**\n` +
      `⚡ Trading mode: **${this.deps.tradingMode}**\n` +
      `🎯 Micro-burst: **${micro ? `${micro.enabled ? micro.mode : 'OFF'}` : 'N/D'}**\n` +
      `🪙 Símbolos: **${symbols.join(', ') || 'N/D'}**\n` +
      `💼 Posiciones abiertas: **${positions.length}**`
    );
  }

  async handleAccount(): Promise<string> {
    const runtime = this.runtime();
    const account = await this.readAccount();
    const dailyPnlPct =
      runtime.dailyPnlPct ??
      (finiteNumber(account.walletBalance) &&
      finiteNumber(runtime.dailyStartBalance) &&
      runtime.dailyStartBalance > 0
        ? (account.walletBalance - runtime.dailyStartBalance) / runtime.dailyStartBalance
        : undefined);
    return (
      `${formatAccountMessage(account)}\n` +
      `📈 Unrealized PnL: **${formatUsd(account.unrealizedPnlTotal)}**\n` +
      `📆 Trades hoy: **${runtime.tradesToday ?? 0}**\n` +
      `🔻 Pérdidas consecutivas: **${runtime.consecutiveLosses ?? 0}**\n` +
      `📊 Daily PnL: **${formatPct(dailyPnlPct, true)}**`
    );
  }

  async handlePositions(): Promise<string> {
    return formatPositionsMessage({ activePositions: await this.readActivePositions() });
  }

  async handleTrade(symbol?: string): Promise<string> {
    const normalized = this.normalizeSymbol(symbol);
    if (!normalized) return `Uso: /trade ETHUSDT`;

    const status = await this.readTradeStatus(normalized);
    if (!status) return `No hay posición activa para ${normalized}`;

    return this.formatTradeStatus(status);
  }

  async handleTrades(): Promise<string> {
    const statuses = await this.readOpenTradeStatuses();
    if (statuses.length === 0) return `📋 **Trades activos**\n🟢 **Sin posiciones activas**`;

    const lines = statuses.map((status) => {
      const protection = [
        `BE ${status.breakEvenExecuted ? 'exec' : status.breakEvenArmed ? 'arm' : 'no'}`,
        `Tr ${status.trailingActive ? 'sí' : 'no'}`,
      ].join(' | ');
      return `${status.symbol} | ${status.side} | ROE ${formatPct(status.currentRoe, true)} | Peak ${formatPct(status.peakRoe, true)} | Worst ${formatPct(status.lowestRoe, true)} | PnL ${formatUsd(status.currentPnl)} | ${protection}`;
    });

    return `📋 **Trades activos**\n${lines.join('\n')}`;
  }

  async handleConfig(): Promise<string> {
    const protection = this.protectionConfig();
    const risk = this.riskConfig();
    const maxHoldMs = protection.maxHoldMs ?? 0;
    const micro = this.runtime().microBurst;

    const configMessage = formatConfigMessage({
      leverage: protection.leverage,
      maxHoldHours: maxHoldMs / 3600000,
      trailingEnabled: (protection.trailingActivationRoe ?? 0) > 0,
      trailingActivationRoe: protection.trailingActivationRoe,
      trailingCallbackRoe: protection.trailingCallbackRoe,
      stopRoe: protection.hardStopRoe,
      takeProfitRoe: protection.tpRoe,
      maxTradesPerDay: risk.maxTradesPerDay,
      dailyLossStopPct: risk.dailyLossStopPct,
      requireBrackets: risk.requireBrackets,
    });

    return (
      `${configMessage}\n` +
      `🎯 Micro-burst: **${micro ? `${micro.enabled ? micro.mode : 'OFF'}` : 'N/D'}**\n` +
      `🪙 Universe: **${this.getActiveSymbols().join(', ') || 'N/D'}**\n` +
      `⏲️ Cooldown: **${(risk.minCooldownMs / 60000).toFixed(1)} min**\n` +
      `🌊 Max liquidity stress: **${formatPct(risk.maxLiquidityStress)}**`
    );
  }

  async handleRisk(): Promise<string> {
    const runtime = this.runtime();
    const account = await this.readAccount();
    const risk = this.riskConfig();
    const positions = await this.readPositionsWithOrders();
    const longCount = positions.filter((row) => row.position.side === 'LONG').length;
    const shortCount = positions.filter((row) => row.position.side === 'SHORT').length;
    const marginUsed = positions.reduce((sum, row) => sum + (row.position.margin ?? 0), 0);
    const notional = positions.reduce((sum, row) => sum + (row.position.notional ?? 0), 0);
    const equityBase =
      finiteNumber(account.equityTotal) && account.equityTotal > 0
        ? account.equityTotal
        : account.walletBalance;
    const marginUsedPct =
      finiteNumber(equityBase) && equityBase > 0 ? marginUsed / equityBase : undefined;
    const notionalToEquity =
      finiteNumber(equityBase) && equityBase > 0 ? notional / equityBase : undefined;
    const dailyPnlPct =
      runtime.dailyPnlPct ??
      (finiteNumber(account.walletBalance) &&
      finiteNumber(runtime.dailyStartBalance) &&
      runtime.dailyStartBalance > 0
        ? (account.walletBalance - runtime.dailyStartBalance) / runtime.dailyStartBalance
        : undefined);

    return (
      `🛡️ **Riesgo**\n\n` +
      `📆 Trades hoy: **${runtime.tradesToday ?? 0} / ${risk.maxTradesPerDay}**\n` +
      `🔻 Pérdidas consecutivas: **${runtime.consecutiveLosses ?? 0}**\n` +
      `📊 Daily PnL: **${formatPct(dailyPnlPct, true)}**\n` +
      `🚨 Daily loss stop: **${formatPct(risk.dailyLossStopPct)}**\n` +
      `⏲️ Cooldown: **${(risk.minCooldownMs / 60000).toFixed(1)} min**\n` +
      `💼 Open positions: **${positions.length}**\n` +
      `📈 LONG/SHORT: **${longCount}/${shortCount}**\n` +
      `🧮 Margin used: **${formatPct(marginUsedPct)}**\n` +
      `⚖️ Notional/equity: **${formatNumber(notionalToEquity, 2)}x**\n` +
      `🧷 Require brackets: **${boolText(risk.requireBrackets)}**`
    );
  }

  async handleBrackets(): Promise<string> {
    const positions = await this.readPositionsWithOrders();
    if (positions.length === 0) return `🛡️ **Brackets**\n🟢 **Sin posiciones activas**`;

    const blocks = positions.map(({ position, orders }) => {
      const sl = orders.find((order) => order.type.includes('STOP'));
      const tp = orders.find((order) => order.type.includes('TAKE_PROFIT'));
      const alert = !sl || !tp ? '\n🚨 **ALERTA:** bracket faltante' : '';
      return (
        `🛡️ **${position.symbol}** | **${position.side}**\n` +
        `🛑 SL activo: **${sl ? 'Sí' : 'No'}** ${sl ? formatPrice(sl.stopPrice) : ''}\n` +
        `🎯 TP activo: **${tp ? 'Sí' : 'No'}** ${tp ? formatPrice(tp.stopPrice) : ''}${alert}`
      );
    });
    return blocks.join('\n\n');
  }

  getActiveSymbols(): string[] {
    const symbols = this.deps.getActiveSymbols?.() ?? [];
    return [...new Set(symbols.map((symbol) => this.normalizeSymbol(symbol)).filter(Boolean))];
  }

  private async readAccount(): Promise<AccountMessageInput & { unrealizedPnlTotal?: number }> {
    const snapshot =
      typeof this.deps.exchange.getUSDTAccountSnapshot === 'function'
        ? await this.deps.exchange.getUSDTAccountSnapshot()
        : undefined;
    const wallet = snapshot?.walletBalance ?? (await this.safeWalletBalance());
    return {
      walletBalance: wallet,
      equityTotal: snapshot?.equityTotal,
      availableBalance: snapshot?.availableBalance,
      unrealizedPnlTotal: snapshot?.unrealizedPnlTotal,
    };
  }

  private async safeWalletBalance(): Promise<number | undefined> {
    try {
      return await this.deps.exchange.getUSDTBalance();
    } catch {
      return undefined;
    }
  }

  private async readActivePositions(): Promise<PositionMessageInput[]> {
    const rows = await this.readPositionsWithOrders();
    return rows.map(({ position, orders }) => {
      const tp = orders.find((order) => order.type.includes('TAKE_PROFIT'));
      const sl = orders.find((order) => order.type.includes('STOP'));
      return {
        symbol: position.symbol,
        side: position.side,
        size: position.qtyAbs,
        margin: position.margin,
        roi: position.roe,
        pnl: position.pnl,
        durationHours: position.durationHours,
        tpPrice: tp?.stopPrice,
        slPrice: sl?.stopPrice,
        tpRoe: position.tpRoe,
        slRoe: position.slRoe,
        baseAsset: baseAssetFromSymbol(position.symbol),
      };
    });
  }

  private async readPositionsWithOrders(): Promise<
    Array<{
      position: {
        symbol: string;
        side: Side;
        qtyAbs?: number;
        margin?: number;
        notional?: number;
        roe?: number;
        pnl?: number;
        durationHours?: number;
        tpRoe?: number;
        slRoe?: number;
      };
      markPrice?: number;
      orders: CloseOrder[];
    }>
  > {
    const output: Array<{ position: any; markPrice?: number; orders: CloseOrder[] }> = [];
    for (const symbol of this.getActiveSymbols()) {
      const state = this.stateForSymbol(symbol).get();
      for (const side of ['LONG', 'SHORT'] as Side[]) {
        const position = await this.deps.exchange
          .readActivePosition(symbol, side)
          .catch(() => null);
        if (!position) continue;
        const markPrice = await this.deps.exchange.getMarkPrice(symbol).catch(() => undefined);
        const margin =
          position.isolatedMargin ??
          (position.entryPrice > 0 && position.leverage > 0
            ? (position.entryPrice * position.qtyAbs) / position.leverage
            : undefined);
        const notional = finiteNumber(markPrice)
          ? markPrice * position.qtyAbs
          : position.entryPrice * position.qtyAbs;
        const roe = finiteNumber(position.roePct)
          ? position.roePct / 100
          : finiteNumber(markPrice)
            ? calculateRoe(side, position.entryPrice, markPrice, position.leverage)
            : undefined;
        const orders = await this.deps.exchange
          .listCloseOrdersForSide(symbol, side)
          .catch(() => []);
        const sameStatePosition =
          state.lastSide === side && (state.mode === 'LONG_RIDE' || state.mode === 'SHORT_RIDE');
        output.push({
          position: {
            symbol,
            side,
            qtyAbs: position.qtyAbs,
            margin,
            notional,
            roe,
            pnl: position.unrealizedPnl ?? pnlFromRoe(margin, roe),
            durationHours:
              sameStatePosition && state.lastEntryAt
                ? (Date.now() - state.lastEntryAt) / 3600000
                : undefined,
            tpRoe: sameStatePosition ? state.lastTakeProfitRoe : undefined,
            slRoe: sameStatePosition ? state.lastStopRoe : undefined,
          },
          markPrice,
          orders,
        });
      }
    }
    return output;
  }

  private async readOpenTradeStatuses(): Promise<TradeStatusDetails[]> {
    const statuses: TradeStatusDetails[] = [];
    for (const symbol of this.getActiveSymbols()) {
      const status = await this.readTradeStatus(symbol);
      if (status) statuses.push(status);
    }
    return statuses;
  }

  private async readTradeStatus(symbol: string): Promise<TradeStatusDetails | null> {
    const stateStore = this.stateForSymbol(symbol);
    const state = stateStore.get();
    const preferredSides: Side[] =
      state.lastSide === 'SHORT' ? ['SHORT', 'LONG'] : ['LONG', 'SHORT'];

    for (const side of preferredSides) {
      const position = await this.deps.exchange.readActivePosition(symbol, side).catch(() => null);
      if (!position) continue;

      const markPrice = await this.deps.exchange.getMarkPrice(symbol).catch(() => undefined);
      const entryPrice = position.entryPrice;
      const leverage = position.leverage;
      const quantity = position.qtyAbs;
      const margin =
        position.isolatedMargin ??
        (entryPrice > 0 && leverage > 0 && quantity > 0
          ? (entryPrice * quantity) / leverage
          : undefined);
      const currentRoe = finiteNumber(position.roePct)
        ? position.roePct / 100
        : finiteNumber(markPrice)
          ? calculateRoe(side, entryPrice, markPrice, leverage)
          : undefined;
      const currentPnl = position.unrealizedPnl ?? pnlFromRoe(margin, currentRoe);
      const sameStatePosition =
        state.lastSide === side && (state.mode === 'LONG_RIDE' || state.mode === 'SHORT_RIDE');
      const durationHours =
        sameStatePosition && state.lastEntryAt
          ? (Date.now() - state.lastEntryAt) / 3600000
          : undefined;
      const orders = await this.deps.exchange.listCloseOrdersForSide(symbol, side).catch(() => []);
      const sl = orders.find((order) => order.type.includes('STOP'));
      const tp = orders.find((order) => order.type.includes('TAKE_PROFIT'));
      const protection = this.protectionConfig();
      const peakRoe = sameStatePosition ? state.peakRoe : undefined;
      const lowestRoe = sameStatePosition ? state.lowestRoe : undefined;
      const trailingActivationRoe =
        state.lastTrailingActivationRoe ?? protection.trailingActivationRoe ?? 0.15;
      const trailingActive =
        finiteNumber(state.lastTrailStop) ||
        (finiteNumber(currentRoe) && currentRoe >= trailingActivationRoe) ||
        (finiteNumber(peakRoe) && peakRoe >= trailingActivationRoe);

      return {
        symbol,
        side,
        entryPrice,
        markPrice,
        quantity,
        margin,
        leverage,
        currentRoe,
        currentPnl,
        durationHours,
        tradeId: sameStatePosition ? state.lastTradeId : undefined,
        mode: state.mode,
        peakRoe,
        lowestRoe,
        breakEvenArmed: state.breakEvenArmed === true,
        breakEvenExecuted: state.breakEvenExecuted === true,
        lastBreakEvenStop: state.lastBreakEvenStop,
        lastStopPrice: state.lastStopPrice,
        lastTrailStop: state.lastTrailStop,
        trailingActive,
        trailingActivationRoe,
        slPrice: sl?.stopPrice,
        tpPrice: tp?.stopPrice,
        hasSL: Boolean(sl),
        hasTP: Boolean(tp),
      };
    }

    return null;
  }

  private formatTradeStatus(status: TradeStatusDetails): string {
    const bracketWarning =
      !status.hasSL || !status.hasTP ? `\n🚨 **WARNING:** bracket faltante` : '';
    const beText = status.breakEvenExecuted ? 'ejecutado' : status.breakEvenArmed ? 'armado' : 'no';
    const trailingText = status.trailingActive
      ? `activo (desde ${formatPct(status.trailingActivationRoe, true)})`
      : `no (desde ${formatPct(status.trailingActivationRoe, true)})`;

    return (
      `📌 **Trade Status**\n` +
      `${status.symbol} **${status.side}**\n\n` +
      `Entrada: **${formatTradePrice(status.entryPrice)}**\n` +
      `Mark: **${formatTradePrice(status.markPrice)}**\n` +
      `Cantidad: **${formatNumber(status.quantity, 6)}**\n` +
      `Margen: **${formatUsd(status.margin)}**\n` +
      `Leverage: **${finiteNumber(status.leverage) ? `${status.leverage}x` : 'N/D'}**\n` +
      `ROE actual: **${formatPct(status.currentRoe, true)}**\n` +
      `PnL: **${formatUsd(status.currentPnl)}**\n\n` +
      `**Picos:**\n` +
      `Peak: **${formatPct(status.peakRoe, true)}**\n` +
      `Worst: **${formatPct(status.lowestRoe, true)}**\n` +
      `MFE/MAE: **${formatPct(status.peakRoe, true)} / ${formatPct(status.lowestRoe, true)}**\n\n` +
      `**Protección:**\n` +
      `BE: **${beText}**\n` +
      `Last BE stop: **${formatTradePrice(status.lastBreakEvenStop)}**\n` +
      `Trailing: **${trailingText}**\n` +
      `Last SL state: **${formatTradePrice(status.lastStopPrice)}**\n` +
      `Last trail stop: **${formatTradePrice(status.lastTrailStop)}**\n\n` +
      `**Brackets:**\n` +
      `SL: **${status.hasSL ? formatTradePrice(status.slPrice) : 'FALTA'}**\n` +
      `TP: **${status.hasTP ? formatTradePrice(status.tpPrice) : 'FALTA'}**${bracketWarning}\n\n` +
      `Duración: **${formatDurationHours(status.durationHours)}**\n` +
      `Trade ID: **${status.tradeId ?? 'N/D'}**\n` +
      `State: **${status.mode ?? 'N/D'}**`
    );
  }

  async handleResetRisk(reason: string, actor: string): Promise<string> {
    if (!this.deps.resetRisk) return '♻️ Reset no disponible: no hay ledger de pérdidas activo.';
    if (!reason.trim()) return '♻️ Uso: /reset_risk <motivo>';
    try {
      const result = this.deps.resetRisk(reason.trim(), actor);
      this.deps.logger?.warn('telegram_risk_reset', { actor, reason: reason.trim(), result });
      return `♻️ ${result}`;
    } catch (error) {
      this.deps.logger?.error('telegram_risk_reset_failed', { actor, error: String(error) });
      return `♻️ Reset falló: ${String(error)}`;
    }
  }

  private protectionConfig(): ProtectionConfig {
    return this.deps.settings.getProtectionConfig();
  }

  private riskConfig(): RiskConfig {
    return this.deps.settings.getRiskConfig();
  }

  private stateForSymbol(symbol?: string) {
    const normalized = this.normalizeSymbol(symbol);
    const state = this.deps.state as any;
    return normalized && typeof state.forSymbol === 'function'
      ? state.forSymbol(normalized)
      : this.deps.state;
  }

  private runtime() {
    return this.deps.getRuntimeSnapshot?.() ?? { tradingMode: this.deps.tradingMode };
  }

  private normalizeSymbol(symbol?: string): string {
    return String(symbol || '')
      .trim()
      .toUpperCase();
  }
}
