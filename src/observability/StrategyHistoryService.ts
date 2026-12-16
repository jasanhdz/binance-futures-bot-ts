import { type Side } from '../shared/types';
import { type StrategyIdentity } from '../strategies/StrategyIdentity';
import { type Logger } from './Logger';
import {
  type HistoryStrategy,
  type TradeHistoryLogger,
  getPortfolioSessionId,
} from '../persistence/TradeHistoryLogger';

export type HistoryProvenance = Pick<
  StrategyIdentity,
  'strategyVersion' | 'strategyHash' | 'configHash' | 'codeCommitSha'
>;

export interface StrategyHistoryServiceDeps {
  logger: Logger;
  historyLogger: TradeHistoryLogger;
  tradingMode(): string;
  strategyIdentity(strategy: HistoryStrategy): HistoryProvenance;
  strategyForSymbol(symbol: string, tradeId?: string): HistoryStrategy;
  tradesToday(): number;
  consecutiveLosses(): number;
}

export interface HistoryTradeEventInput {
  tradeId?: string;
  price?: number;
  roe?: number;
  oldStop?: number;
  newStop?: number;
  oldTp?: number;
  newTp?: number;
  reason?: string;
  strategy?: HistoryStrategy;
  identity?: HistoryProvenance;
  metadata?: Record<string, unknown>;
}

export interface HistoryAccountSnapshotInput {
  symbol?: string;
  walletBalance?: number;
  availableBalance?: number;
  unrealizedPnl?: number;
  dailyPnlPct?: number;
  positionOpen?: boolean;
  side?: Side;
  entryPrice?: number;
  markPrice?: number;
  roe?: number;
  marginUsed?: number;
  quantity?: number;
  leverage?: number;
  metadata?: Record<string, unknown>;
}

export class StrategyHistoryService {
  constructor(private readonly deps: StrategyHistoryServiceDeps) {}

  async logTradeEvent(
    symbol: string,
    event: string,
    input: HistoryTradeEventInput = {},
  ): Promise<void> {
    const strategy = input.strategy ?? this.deps.strategyForSymbol(symbol, input.tradeId);
    const identity = input.identity ?? this.deps.strategyIdentity(strategy);
    await this.deps.historyLogger.logTradeEvent({
      trade_id: input.tradeId,
      portfolio_session_id: getPortfolioSessionId(),
      symbol,
      strategy,
      strategy_version: identity.strategyVersion,
      strategy_hash: identity.strategyHash,
      config_hash: identity.configHash,
      code_commit_sha: identity.codeCommitSha,
      mode: this.deps.tradingMode(),
      event,
      price: input.price,
      roe: input.roe,
      old_stop: input.oldStop,
      new_stop: input.newStop,
      old_tp: input.oldTp,
      new_tp: input.newTp,
      reason: input.reason,
      metadata: input.metadata,
    });
  }

  async logAccountSnapshot(input: HistoryAccountSnapshotInput = {}): Promise<void> {
    const notional =
      input.entryPrice && input.quantity ? input.entryPrice * input.quantity : undefined;
    await this.deps.historyLogger.logAccountSnapshot({
      portfolio_session_id: getPortfolioSessionId(),
      mode: this.deps.tradingMode(),
      wallet_balance: input.walletBalance,
      available_balance: input.availableBalance ?? input.walletBalance,
      unrealized_pnl: input.unrealizedPnl,
      daily_pnl_pct: input.dailyPnlPct,
      trades_today: this.deps.tradesToday(),
      consecutive_losses: this.deps.consecutiveLosses(),
      open_positions_count: input.positionOpen ? 1 : 0,
      total_margin_used: input.marginUsed,
      total_notional: notional,
      symbols: input.symbol
        ? [
            {
              symbol: input.symbol,
              position_open: input.positionOpen,
              side: input.side,
              entry_price: input.entryPrice,
              mark_price: input.markPrice,
              roe: input.roe,
              unrealized_pnl: input.unrealizedPnl,
              margin_used: input.marginUsed,
              notional,
            },
          ]
        : undefined,
      portfolio_exposure: {
        long_symbols: input.positionOpen && input.side === 'LONG' ? 1 : 0,
        short_symbols: input.positionOpen && input.side === 'SHORT' ? 1 : 0,
        total_symbols: input.positionOpen ? 1 : 0,
        total_margin_used: input.marginUsed,
        total_notional: notional,
      },
      metadata: input.metadata,
    });
  }
}
