import { Exchange } from '../ports/Exchange';
import { Logger } from '../ports/Logger';
import { StateStore } from '../ports/StateStore';
import { NinjaConfigManager } from '../../infra/config/ConfigLoader';

export type TelegramCommandName =
  | 'help'
  | 'status'
  | 'account'
  | 'positions'
  | 'trade'
  | 'trades'
  | 'config'
  | 'risk'
  | 'brackets';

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
  configManager: NinjaConfigManager;
  logger?: Logger;
  tradingMode: string;
  getRuntimeSnapshot?: () => RuntimeSnapshot;
  getActiveSymbols?: () => string[];
}

export interface TelegramCommandRouterOptions {
  allowedChatIds: string[];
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
}
