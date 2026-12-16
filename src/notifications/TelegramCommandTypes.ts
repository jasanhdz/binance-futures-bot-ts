import { type Exchange } from '../exchange/Exchange';
import { type Logger } from '../observability/Logger';
import { type StateStore } from '../persistence/StateStore';
import type { TradingSettings } from '../config/TradingSettings';

export type TelegramCommandName =
  | 'help'
  | 'status'
  | 'account'
  | 'positions'
  | 'trade'
  | 'trades'
  | 'config'
  | 'risk'
  | 'brackets'
  | 'reset_risk';

export type TelegramCommandResponse = string | string[];

export interface TelegramInboundMessage {
  chatId: string;
  text?: string;
  messageId?: number;
  fromUserId?: string;
  fromUsername?: string;
}

export interface ParsedTelegramCommand {
  name: TelegramCommandName | 'unknown';
  args: string[];
  raw: string;
}

export interface RuntimeSnapshot {
  tradingMode: string;
  isRunning?: boolean;
  tradesToday?: number;
  consecutiveLosses?: number;
  dailyStartBalance?: number | null;
  dailyPnlPct?: number;
  lastTradeDayReset?: number;
  liquidityStressBySymbol?: Record<string, number>;
  microBurst?: { enabled: boolean; mode: string };
}

export interface TelegramCommandHandlerDeps {
  exchange: Exchange;
  state: StateStore;
  settings: Pick<TradingSettings, 'getProtectionConfig' | 'getRiskConfig'>;
  logger?: Logger;
  tradingMode: string;
  getRuntimeSnapshot?: () => RuntimeSnapshot;
  getActiveSymbols?: () => string[];
  /** Clears a latched consecutive-loss halt in the net-loss ledger. Returns a status line. */
  resetRisk?: (reason: string, actor: string) => string;
}

export interface TelegramCommandRouterOptions {
  allowedChatIds: string[];
  /** Telegram user ids allowed to run state-changing commands (/reset_risk). */
  allowedUserIds?: string[];
  rateLimitMs?: number;
  now?: () => number;
}

export interface TelegramCommandHandlersPort {
  handleHelp(): Promise<TelegramCommandResponse> | TelegramCommandResponse;
  handleStatus(): Promise<TelegramCommandResponse>;
  handleAccount(): Promise<TelegramCommandResponse>;
  handlePositions(): Promise<TelegramCommandResponse>;
  handleTrade(symbol?: string): Promise<TelegramCommandResponse>;
  handleTrades(): Promise<TelegramCommandResponse>;
  handleConfig(): Promise<TelegramCommandResponse>;
  handleRisk(): Promise<TelegramCommandResponse>;
  handleBrackets(): Promise<TelegramCommandResponse>;
  handleResetRisk(reason: string, actor: string): Promise<TelegramCommandResponse>;
}
