import type { ExchangeAccountReadPort } from '../exchange/Exchange';
import { type Logger } from '../observability/Logger';

export type TelegramCommandName = 'help' | 'status' | 'account' | 'config';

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
  isRunning?: boolean;
  /** Snapshots of the daily portfolio strategies, by name. */
  portfolioStrategies?: Record<string, Record<string, unknown>>;
}

/** What `/config` shows (no secrets: names, modes and hashes only). */
export interface ConfigSummary {
  environment: string;
  mode: string;
  configPath: string;
  configHash: string;
  /** Effective mode of each strategy. */
  strategies: { name: string; mode: string }[];
}

export interface TelegramCommandHandlerDeps {
  exchange: ExchangeAccountReadPort;
  logger?: Logger;
  getRuntimeSnapshot?: () => RuntimeSnapshot;
  config: ConfigSummary;
}

export interface TelegramCommandRouterOptions {
  allowedChatIds: string[];
  /** Telegram user ids allowed to run state-changing commands (none today). */
  allowedUserIds?: string[];
  rateLimitMs?: number;
  now?: () => number;
}

export interface TelegramCommandHandlersPort {
  handleHelp(): Promise<TelegramCommandResponse> | TelegramCommandResponse;
  handleStatus(): Promise<TelegramCommandResponse>;
  handleAccount(): Promise<TelegramCommandResponse>;
  handleConfig(): Promise<TelegramCommandResponse>;
}
