/**
 * Startup summary: one account snapshot per open position (or one flat snapshot)
 * in the trade history, and the Telegram startup message. Telegram failures never
 * block trading.
 */
import type { Side } from '../shared/types';
import type { Logger } from '../observability/Logger';
import type { TradingExchangePort, USDTAccountSnapshot } from '../exchange/Exchange';
import type { TradingSettings } from '../config/TradingSettings';
import type { Notifier } from '../notifications/Notifier';
import type { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import type { StrategyHistoryService } from '../observability/StrategyHistoryService';
import {
  formatStartupMessage,
  type PositionMessageInput,
} from '../notifications/StatusMessageFormatter';
import { pnlFromRoe } from '../positions/CloseAccounting';
import type { StartupIdentity } from './StartupIdentity';

export interface StartupReportDeps {
  exchange: TradingExchangePort;
  logger: Logger;
  notifier: Notifier;
  settings: Pick<
    TradingSettings,
    'getMicroBurstConfig' | 'getProtectionConfig' | 'getRiskConfig' | 'getGuardianConfig'
  >;
  states: SymbolStateRegistry;
  history: Pick<StrategyHistoryService, 'logAccountSnapshot'>;
  tradingMode: string;
  /** `telegram.notifications.startup`: send the startup notice to the alerts channel. */
  startupNotice?: boolean;
}

export async function reportStartup(
  deps: StartupReportDeps,
  input: {
    identity: StartupIdentity;
    symbols: string[];
    walletBalance: number | null;
    account: USDTAccountSnapshot;
  },
): Promise<void> {
  const { exchange, logger, settings } = deps;
  const { walletBalance, account } = input;
  const protection = settings.getProtectionConfig();
  const risk = settings.getRiskConfig();
  const guardian = settings.getGuardianConfig(protection);
  const wallet = account.walletBalance ?? walletBalance ?? undefined;

  const positions: PositionMessageInput[] = [];
  for (const symbol of input.symbols) {
    const symbolState = deps.states.forSymbol(symbol).get();
    if (symbolState.mode === 'IDLE') continue;
    const side = symbolState.lastSide as Side;
    const markPrice = await exchange.getMarkPrice(symbol);
    const position = await exchange.readActivePosition(symbol, side);
    const entryPrice = symbolState.lastEntryPrice || position?.entryPrice || markPrice;
    const leverage =
      position?.leverage ||
      symbolState.lastActualLeverage ||
      symbolState.lastLeverage ||
      protection.leverage;
    const qtyAbs = position?.qtyAbs || symbolState.lastEntryQty || 0;
    const marginUsed =
      position?.isolatedMargin ||
      symbolState.lastEntryMargin ||
      (entryPrice > 0 && leverage > 0 && qtyAbs > 0 ? (entryPrice * qtyAbs) / leverage : 0);
    const durationMs = symbolState.lastEntryAt ? Date.now() - symbolState.lastEntryAt : 0;
    const roi =
      side === 'SHORT'
        ? ((entryPrice - markPrice) / entryPrice) * leverage
        : ((markPrice - entryPrice) / entryPrice) * leverage;
    const pnl =
      typeof position?.unrealizedPnl === 'number' && Number.isFinite(position.unrealizedPnl)
        ? position.unrealizedPnl
        : pnlFromRoe(marginUsed, roi);
    const ownedOrders = (await exchange.listCloseOrdersForSide(symbol, side)).filter(
      (order) => order.owner === 'BOT',
    );
    positions.push({
      symbol,
      side,
      strategy: symbolState.lastStrategy,
      size: qtyAbs,
      margin: marginUsed,
      leverage,
      roi,
      pnl,
      durationHours: durationMs / 3600000,
      tpPrice: ownedOrders.find((order) => order.type.includes('TAKE_PROFIT'))?.stopPrice,
      slPrice: ownedOrders.find((order) => order.type.includes('STOP'))?.stopPrice,
      tpRoe: symbolState.lastTakeProfitRoe ?? protection.tpRoe ?? 0.25,
      slRoe: symbolState.lastStopRoe ?? protection.hardStopRoe ?? -0.15,
    });
    await deps.history.logAccountSnapshot({
      symbol,
      walletBalance: wallet,
      availableBalance: account.availableBalance,
      unrealizedPnl: pnl,
      positionOpen: true,
      side,
      entryPrice,
      markPrice,
      roe: roi,
      marginUsed,
      quantity: qtyAbs,
      leverage,
      metadata: { event: 'startup' },
    });
  }
  logger.info('startup_open_positions', {
    count: positions.length,
    positions: positions.map((position) => ({
      symbol: position.symbol,
      side: position.side,
      strategy: position.strategy ?? null,
      size: position.size,
      stopPrice: position.slPrice ?? null,
    })),
  });
  if (positions.length === 0) {
    await deps.history.logAccountSnapshot({
      symbol: input.symbols[0],
      walletBalance: wallet,
      availableBalance: account.availableBalance,
      positionOpen: false,
      metadata: { event: 'startup' },
    });
  }

  const micro = settings.getMicroBurstConfig();
  const message = formatStartupMessage({
    identity: input.identity,
    microBurst: micro,
    mode: {
      tradingMode: deps.tradingMode,
      liveEnabled: micro.mode === 'LIVE',
      strategy: 'MICRO_BURST',
      shortsEnabled: true,
      activeSymbols: input.symbols,
    },
    account: {
      walletBalance: wallet,
      equityTotal: account.equityTotal,
      availableBalance: account.availableBalance,
    },
    config: {
      leverage: protection.leverage,
      maxHoldHours: Number(protection.maxHoldMs ?? 0) / 3600000,
      trailingEnabled: (guardian.trailingActivationRoe ?? 0) > 0,
      trailingActivationRoe: guardian.trailingActivationRoe,
      trailingCallbackRoe: guardian.trailingCallbackRoe,
      stopRoe: protection.hardStopRoe,
      takeProfitRoe: protection.tpRoe,
      maxTradesPerDay: risk.maxTradesPerDay,
      dailyLossStopPct: risk.dailyLossStopPct,
      requireBrackets: risk.requireBrackets,
    },
    activePositions: positions,
  });
  if (deps.startupNotice === false) return;
  // Alerts channel, independent of `telegram.notifications.trades` (it used to ride on the
  // trades route, so `trades: false` silently dropped the startup notice).
  void Promise.resolve()
    .then(() => deps.notifier.send('alerts', message))
    .catch((error) => {
      // Telegram is operational telemetry, not a prerequisite for trading.
      logger.warn('startup_telegram_notification_failed', { error: String(error) });
    });
}
