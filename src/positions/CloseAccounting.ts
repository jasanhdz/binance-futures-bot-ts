import type { BotState, Side } from '../shared/types';
import type { Logger } from '../observability/Logger';
import type { TradingExchangePort } from '../exchange/Exchange';
import type { StrategyHistoryService } from '../observability/StrategyHistoryService';
import {
  type HistoryStrategy,
  type TradeHistoryLogger,
  generateStrategyTradeId,
  getPortfolioSessionId,
} from '../persistence/TradeHistoryLogger';
import { VERIFIED_BOT_TRADE_OWNERSHIP } from '../persistence/TradeOwnership';
import type { StrategyLossStateRegistry } from '../persistence/StrategyLossStateRegistry';
import type { TradeProvenance } from '../persistence/TradeProvenance';
import type { StrategyRiskSessionService } from '../risk/StrategyRiskSessionService';
import { isMicroBurstStrategy } from '../strategies/MicroBurstLegacy';
import {
  describeExit,
  formatSignedUsd,
  type ExitTrigger,
} from '../notifications/ExitMessageFormatter';
import type { TradeNotifier } from '../notifications/TradeNotifier';
import { isVerifiedBotOwnedState, isVerifiedBotPosition } from './PositionOwnership';

export interface ExitFacts {
  exitPrice?: number;
  finalRoe?: number;
  pnl?: number;
  pnlEstimated?: boolean;
  /** When the position actually closed (defaults to now). */
  closedAtMs?: number;
  /** What closed it, when the close evidence identifies it (labels the exit). */
  trigger?: ExitTrigger;
  /**
   * The exact net PnL comes from a verified settlement (ledger, account fills). A bot
   * position excluded from metrics only while its entry awaited recovery (protection
   * failed, unprotected close) is then recorded: the ledger already counts it (N5).
   */
  settlementVerified?: boolean;
}

export function calculateRoe(
  side: Side,
  entryPrice: number,
  markPrice: number,
  leverage: number,
): number {
  if (entryPrice <= 0 || leverage <= 0) return 0;
  return side === 'SHORT'
    ? ((entryPrice - markPrice) / entryPrice) * leverage
    : ((markPrice - entryPrice) / entryPrice) * leverage;
}

export function entryMargin(state: BotState): number {
  if (typeof state.lastEntryMargin === 'number' && Number.isFinite(state.lastEntryMargin))
    return state.lastEntryMargin;
  if (state.lastEntryPrice && state.lastEntryQty && state.lastLeverage)
    return (state.lastEntryPrice * state.lastEntryQty) / state.lastLeverage;
  return 0;
}

export function pnlFromRoe(margin: number, roe: number): number {
  if (!Number.isFinite(margin) || !Number.isFinite(roe)) return 0;
  return margin * roe;
}

/**
 * The trigger of a verified micro close from its settlement evidence: the bot's stop
 * when one of the settled close orders is the executed order of its stop, an external
 * close when the settlement was attributed to a close made outside the bot.
 */
export function verifiedCloseTrigger(
  state: Pick<BotState, 'microBurstStopCloseOrderIds' | 'microBurstExternalClose'>,
  identity: { closeOrderIds: readonly string[] },
): ExitTrigger | undefined {
  const stopFills = new Set(state.microBurstStopCloseOrderIds ?? []);
  if (identity.closeOrderIds.some((id) => stopFills.has(id))) return 'STOP';
  return state.microBurstExternalClose ? 'EXTERNAL' : undefined;
}

export interface CloseAccountingDeps {
  exchange: Pick<TradingExchangePort, 'getMarkPrice' | 'getUSDTBalance'>;
  logger: Logger;
  historyLogger: Pick<TradeHistoryLogger, 'logTradeClose'>;
  history: Pick<StrategyHistoryService, 'logTradeEvent' | 'logAccountSnapshot'>;
  riskSession: Pick<StrategyRiskSessionService, 'recordStrategyClose'>;
  lossStates?: StrategyLossStateRegistry;
  provenance: TradeProvenance;
  notifier: TradeNotifier;
  tradingMode: () => string;
  defaultLeverage: () => number;
  bracketPrice: (
    side: Side,
    entry: number,
    roe: number,
    leverage: number,
    type: 'STOP' | 'TP',
  ) => number;
}

/**
 * Records a closed position once: trade-history close row, session risk outcome,
 * loss streak, trade event and account snapshot, then the Telegram exit message.
 * Positions whose ownership is not verified are never counted.
 */
export class CloseAccounting {
  constructor(private readonly deps: CloseAccountingDeps) {}

  async recordExit(
    symbol: string,
    side: Side,
    reason: string,
    botState: BotState,
    exit?: ExitFacts,
  ): Promise<void> {
    const { exchange, logger, provenance } = this.deps;
    const settledRecoveryPending =
      exit?.settlementVerified === true &&
      exit.pnl !== undefined &&
      botState.metricsExclusionReason === 'ENTRY_RECOVERY_PENDING' &&
      isVerifiedBotPosition(botState);
    if (!isVerifiedBotOwnedState(botState) && !settledRecoveryPending) {
      logger.warn('excluded_position_close_not_recorded', {
        symbol,
        side,
        reason,
        tradeId: botState.lastTradeId,
        ownershipStatus: botState.ownershipStatus ?? 'UNKNOWN',
        exclusionReason: botState.metricsExclusionReason ?? 'UNVERIFIED_OWNERSHIP',
        metricsUpdated: false,
      });
      return;
    }
    const entryPrice = botState.lastEntryPrice || 0;
    const leverage =
      botState.lastLeverage || botState.lastActualLeverage || this.deps.defaultLeverage();
    const exitPrice = exit?.exitPrice ?? (await exchange.getMarkPrice(symbol));
    const finalRoe =
      exit?.finalRoe ?? calculateRoe(side, entryPrice || exitPrice, exitPrice, leverage);
    const pnl = exit?.pnl;
    const closedAtMs = exit?.closedAtMs ?? Date.now();
    const durationMs = closedAtMs - (botState.lastEntryAt || closedAtMs);
    const exitType = describeExit({
      reason,
      pnl,
      trigger: exit?.trigger,
      botState,
      side,
      exitPrice,
      computeBracketPrice: (exitSide, entry, roe, lev, type) =>
        this.deps.bracketPrice(exitSide, entry, roe, lev, type),
    });
    const margin = entryMargin(botState);
    const pnlText = pnl === undefined ? 'UNKNOWN (exact close unavailable)' : formatSignedUsd(pnl);
    const closeStrategy: HistoryStrategy = isMicroBurstStrategy(botState.lastStrategy)
      ? 'MICRO_BURST'
      : provenance.strategyForSymbol(symbol, botState.lastTradeId);
    const closeIdentity = provenance.identityFor(closeStrategy);
    const tradeId =
      botState.lastTradeId ??
      generateStrategyTradeId(closeStrategy, symbol, new Date(botState.lastEntryAt ?? Date.now()));

    await this.deps.historyLogger.logTradeClose({
      ...VERIFIED_BOT_TRADE_OWNERSHIP,
      trade_id: tradeId,
      portfolio_session_id: getPortfolioSessionId(),
      symbol,
      strategy: closeStrategy,
      strategy_version: botState.lastStrategyVersion ?? closeIdentity.strategyVersion,
      strategy_hash: botState.lastStrategyHash ?? closeIdentity.strategyHash,
      config_hash: botState.lastConfigHash ?? closeIdentity.configHash,
      code_commit_sha: botState.lastCodeCommitSha ?? closeIdentity.codeCommitSha,
      mode: this.deps.tradingMode(),
      side,
      opened_at: botState.lastEntryAt ? new Date(botState.lastEntryAt).toISOString() : undefined,
      closed_at: new Date(closedAtMs).toISOString(),
      entry_price: entryPrice || undefined,
      exit_price: exitPrice,
      quantity: botState.lastEntryQty,
      leverage,
      position_fraction: botState.lastPositionFraction,
      exit_reason: reason,
      pnl_usdt: pnl,
      roe: finalRoe,
      fees_estimated: botState.lastCommissionEstimate,
      duration_minutes: durationMs / 60000,
      mfe_roe: botState.peakRoe,
      mae_roe: botState.lowestRoe,
      max_drawdown_roe: botState.lowestRoe,
      status: 'CLOSED',
      metadata: {
        estimated: pnl === undefined,
        pnl_status:
          pnl === undefined
            ? 'UNKNOWN_EXACT_CLOSE_UNAVAILABLE'
            : exit?.pnlEstimated
              ? 'ESTIMATED_FROM_MARK_PRICE'
              : 'EXACT_SUPPLIED',
        mark_price_close_reference: true,
        exit_type: exitType.canonicalExitType,
        canonical_exit_type: exitType.canonicalExitType,
        display_exit_label: exitType.displayExitLabel,
        reason_detail: exitType.reason,
        exit_reason_label_mismatch: exitType.labelMismatch,
        mismatch_reason: exitType.mismatchReason,
      },
    });
    const exactPnl = pnl !== undefined && exit?.pnlEstimated !== true;
    if (closeStrategy === 'MICRO_BURST' && exactPnl) {
      this.deps.riskSession.recordStrategyClose({
        strategyId: closeStrategy,
        symbol,
        tradeId,
        pnlUsdt: pnl!,
        closedAt: closedAtMs,
        reason,
      });
    }
    if (exactPnl && this.deps.lossStates) {
      const lossStrategyId =
        botState.positionOwner === 'EXTERNAL' ||
        botState.tradeOrigin === 'MANUAL_EXTERNAL' ||
        tradeId.startsWith('MANUAL-')
          ? 'MANUAL'
          : closeStrategy;
      if (lossStrategyId === 'MANUAL' || lossStrategyId === 'MICRO_BURST') {
        await this.deps.lossStates.record(lossStrategyId, this.deps.tradingMode(), {
          tradeId,
          closedAt: new Date(closedAtMs).toISOString(),
          pnlUsdt: pnl!,
        });
        logger.info('strategy_loss_streak_updated', {
          symbol,
          tradeId,
          strategyId: lossStrategyId,
          consecutiveLosses: this.deps.lossStates.trackerValue(lossStrategyId),
        });
      }
    }
    const currentBalance = await exchange.getUSDTBalance();
    await this.deps.history.logTradeEvent(symbol, 'TRADE_CLOSED', {
      tradeId,
      price: exitPrice,
      roe: finalRoe,
      reason,
      metadata: {
        pnl,
        pnlStatus: pnl === undefined ? 'UNKNOWN_EXACT_CLOSE_UNAVAILABLE' : 'EXACT_SUPPLIED',
        exitType: exitType.canonicalExitType,
        canonicalExitType: exitType.canonicalExitType,
        displayExitLabel: exitType.displayExitLabel,
        exitReasonLabelMismatch: exitType.labelMismatch,
        mismatchReason: exitType.mismatchReason,
      },
    });
    await this.deps.history.logAccountSnapshot({
      symbol,
      walletBalance: currentBalance,
      availableBalance: currentBalance,
      unrealizedPnl: 0,
      positionOpen: false,
      side,
      entryPrice,
      markPrice: exitPrice,
      roe: finalRoe,
      marginUsed: margin,
      quantity: botState.lastEntryQty,
      leverage,
      metadata: { event: 'trade_close', tradeId, exitReason: reason },
    });
    await this.deps.notifier.exit({
      symbol,
      side,
      emoji: exitType.emoji,
      title: exitType.title,
      reason: exitType.reason,
      entryPrice,
      exitPrice,
      finalRoe,
      pnlText,
      margin,
      durationHours: (durationMs / 3600000).toFixed(2),
      peakRoe: botState.peakRoe || 0,
      lowestRoe: botState.lowestRoe || 0,
      balance: currentBalance,
    });
  }
}
