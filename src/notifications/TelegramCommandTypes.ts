import { type Exchange } from '../exchange/Exchange';
import { type Logger } from '../observability/Logger';
import { type StateStore } from '../persistence/StateStore';
import type { TradingSettings } from '../config/TradingSettings';

/** A reply already in Telegram HTML (dynamic parts escaped with `escapeTelegramHtml`). */
export interface TelegramHtmlReply {
  readonly html: string;
}

/**
 * Plain strings use the light markup of the other messages (`**bold**`, `` `code` ``) and
 * are HTML-escaped by the sender; `{ html }` replies are sent as they are.
 */
export type TelegramCommandResponse =
  | string
  | TelegramHtmlReply
  | Array<string | TelegramHtmlReply>;

/** Telegram chat type: `private`, `group`, `supergroup` or `channel`. */
export type TelegramChatType = 'private' | 'group' | 'supergroup' | 'channel';

export interface TelegramInboundMessage {
  chatId: string;
  chatType?: TelegramChatType | string;
  text?: string;
  messageId?: number;
  fromUserId?: string;
  fromUsername?: string;
}

/** `query` = read-only; `action` = changes state (gated by `telegram.action_commands_enabled`). */
export type TelegramCommandKind = 'query' | 'action';

export interface TelegramCommandContext {
  readonly args: readonly string[];
  readonly chatId: string;
  readonly userId: string;
  /** `telegram:<user id>[:<username>]`, recorded by actions. */
  readonly actor: string;
}

/** One entry of the router's command registry. */
export interface TelegramCommandSpec {
  /** Lower-case name without the slash (`status`, `reset_risk`). */
  readonly name: string;
  readonly kind: TelegramCommandKind;
  /** Spanish one-liner for /help. */
  readonly summary: string;
  /** Arguments shown in /help (`[trend|funding|combo]`, `<motivo>`). */
  readonly usage?: string;
  run(context: TelegramCommandContext): Promise<TelegramCommandResponse> | TelegramCommandResponse;
}

export interface ParsedTelegramCommand {
  /** Lower-case command without the slash and the `@bot` suffix. */
  name: string;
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
  /** TELEGRAM_ALLOWED_USER_IDS: the only senders the bot answers. */
  allowedUserIds: readonly string[];
  /** TELEGRAM_CHAT_ID (alerts chat): the one group/channel where commands are accepted. */
  alertsChatId?: string;
  /** `telegram.action_commands_enabled`: whether `action` commands run. */
  actionCommandsEnabled: boolean;
  logger?: Pick<Logger, 'info' | 'warn'>;
  /** Minimum time between two commands of one user (default 1 s). */
  minIntervalMs?: number;
  /** At most this many commands per user per `windowMs` (default 10 per 60 s). */
  maxPerWindow?: number;
  windowMs?: number;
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
