/**
 * getUpdates long-poll of the alerts bot (`telegram.commands_enabled`).
 *
 * The offset (last update id + 1) is persisted (`<data_dir>/state/telegram-commands.json`)
 * BEFORE an update is handled: a crash or restart never runs a command twice (at most once,
 * which is what an action such as /reset_risk needs). Messages older than `maxMessageAgeMs`
 * when they are read (sent while the bot was down, or the backlog of a first start without an
 * offset) are skipped and logged, never executed.
 */
import { readJson, writeJsonAtomic } from '../strategies/portfolio/application/DurableFiles';
import type { Logger } from '../observability/Logger';
import { TelegramService } from './TelegramAdapter';
import type { TelegramCommandRouter } from './TelegramCommandRouter';
import type { TelegramCommandResponse, TelegramHtmlReply } from './TelegramCommandTypes';

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id?: number;
    /** Unix seconds. */
    date?: number;
    text?: string;
    chat?: { id?: number | string; type?: string };
    from?: { id?: number | string; username?: string; is_bot?: boolean };
  };
}

/** Bot API call (`getUpdates`): returns the `result` array. Injected in tests. */
export type TelegramUpdatesTransport = (
  body: { offset?: number; timeout: number; allowed_updates: string[] },
  signal: AbortSignal,
) => Promise<TelegramUpdate[]>;

export interface TelegramOffsetStore {
  load(): number | undefined;
  save(offset: number): void;
}

/** Offset in a small JSON file (atomic replace). An unreadable file = no offset. */
export class FileTelegramOffsetStore implements TelegramOffsetStore {
  constructor(
    private readonly file: string,
    private readonly logger?: Pick<Logger, 'warn'>,
  ) {}

  load(): number | undefined {
    try {
      const offset = readJson<{ offset?: unknown }>(this.file)?.offset;
      return typeof offset === 'number' && Number.isInteger(offset) ? offset : undefined;
    } catch (error) {
      this.logger?.warn('telegram_command_offset_unreadable', { error: String(error) });
      return undefined;
    }
  }

  save(offset: number): void {
    writeJsonAtomic(this.file, { version: 1, offset, updatedAtMs: Date.now() });
  }
}

export class MemoryTelegramOffsetStore implements TelegramOffsetStore {
  constructor(public offset?: number) {}
  load(): number | undefined {
    return this.offset;
  }
  save(offset: number): void {
    this.offset = offset;
  }
}

export interface TelegramBotCommandListenerOptions {
  token: string;
  client: Pick<TelegramService, 'sendHtmlToChat'> &
    Partial<Pick<TelegramService, 'setMyCommandsForChat'>>;
  router: Pick<TelegramCommandRouter, 'handleMessage'> &
    Partial<Pick<TelegramCommandRouter, 'menuCommands'>>;
  /** Chats whose Telegram command menu is set at start (the allowed users' private chats). */
  menuChatIds?: readonly string[];
  offsetStore: TelegramOffsetStore;
  logger?: Logger;
  transport?: TelegramUpdatesTransport;
  /** Pause between polls after an empty or failed poll (default 1 s). */
  pollIntervalMs?: number;
  /** getUpdates long-poll timeout in seconds (default 25). */
  longPollTimeoutS?: number;
  /** Older messages are skipped (default 5 min). */
  maxMessageAgeMs?: number;
  now?: () => number;
}

function isHtmlReply(value: unknown): value is TelegramHtmlReply {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as TelegramHtmlReply).html === 'string'
  );
}

/** Every message of a response as Telegram HTML (strings use the `**bold**` light markup). */
export function responseToHtml(response: TelegramCommandResponse): string[] {
  const parts = Array.isArray(response) ? response : [response];
  return parts.map((part) =>
    isHtmlReply(part) ? part.html : TelegramService.formatForTelegram(part),
  );
}

export class TelegramBotCommandListener {
  private offset: number | undefined;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private abort: AbortController | null = null;
  private readonly now: () => number;

  constructor(private readonly options: TelegramBotCommandListenerOptions) {
    this.now = options.now ?? Date.now;
    this.offset = options.offsetStore.load();
  }

  start(): void {
    if (this.running) return;
    if (!this.options.token) {
      this.options.logger?.warn('telegram_command_listener_disabled_missing_token', {});
      return;
    }
    this.running = true;
    this.options.logger?.info('telegram_command_listener_started', {
      resumeOffset: this.offset ?? null,
    });
    void this.loop();
    void this.publishMenu();
  }

  /** Sets the command menu for `menuChatIds` (best effort: failures are only logged). */
  async publishMenu(): Promise<void> {
    const { client, router, menuChatIds, logger } = this.options;
    if (!client.setMyCommandsForChat || !router.menuCommands || !menuChatIds?.length) return;
    const commands = router.menuCommands();
    for (const chatId of menuChatIds) {
      try {
        await client.setMyCommandsForChat(chatId, commands);
        logger?.info('telegram_command_menu_set', { chats: 1, commands: commands.length });
      } catch (error) {
        logger?.warn('telegram_command_menu_failed', {
          error: String(error).split(this.options.token).join('<redacted>'),
        });
      }
    }
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort();
  }

  private async loop(): Promise<void> {
    const handled = await this.pollOnce();
    if (!this.running) return;
    // Long-poll: ask again at once after updates, pause after an empty/failed poll.
    this.timer = setTimeout(
      () => void this.loop(),
      handled > 0 ? 0 : (this.options.pollIntervalMs ?? 1000),
    );
  }

  /** One getUpdates round; returns the number of updates read. Public for tests. */
  async pollOnce(): Promise<number> {
    let updates: TelegramUpdate[];
    try {
      updates = await this.getUpdates();
    } catch (error) {
      if (this.running || !this.abort?.signal.aborted)
        this.options.logger?.warn('telegram_command_listener_poll_failed', {
          error: String(error).split(this.options.token).join('<redacted>'),
        });
      return 0;
    }
    for (const update of [...updates].sort((a, b) => a.update_id - b.update_id)) {
      if (this.offset !== undefined && update.update_id < this.offset) continue;
      // Acknowledge first: never run the same update twice, even after a crash.
      this.offset = update.update_id + 1;
      try {
        this.options.offsetStore.save(this.offset);
      } catch (error) {
        this.options.logger?.warn('telegram_command_offset_save_failed', {
          error: String(error),
        });
      }
      await this.processUpdate(update);
    }
    return updates.length;
  }

  private async getUpdates(): Promise<TelegramUpdate[]> {
    const timeoutS = this.options.longPollTimeoutS ?? 25;
    this.abort = new AbortController();
    const timer = setTimeout(() => this.abort?.abort(), (timeoutS + 10) * 1000);
    try {
      const transport = this.options.transport ?? this.defaultTransport;
      return await transport(
        { offset: this.offset, timeout: timeoutS, allowed_updates: ['message'] },
        this.abort.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private readonly defaultTransport: TelegramUpdatesTransport = async (body, signal) => {
    const response = await fetch(`https://api.telegram.org/bot${this.options.token}/getUpdates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw new Error(`Telegram HTTP ${response.status}: ${await response.text()}`);
    const data = (await response.json()) as { result?: unknown };
    return Array.isArray(data?.result) ? (data.result as TelegramUpdate[]) : [];
  };

  private async processUpdate(update: TelegramUpdate): Promise<void> {
    const message = update.message;
    const text = message?.text;
    const chatId = message?.chat?.id;
    if (!message || !text || chatId === undefined || chatId === null) return;
    if (!text.trim().startsWith('/')) return;

    const maxAgeMs = this.options.maxMessageAgeMs ?? 300_000;
    if (typeof message.date === 'number' && this.now() - message.date * 1000 > maxAgeMs) {
      this.options.logger?.warn('telegram_command_stale_ignored', {
        updateId: update.update_id,
        ageMs: this.now() - message.date * 1000,
      });
      return;
    }

    let response: TelegramCommandResponse | undefined;
    try {
      response = await this.options.router.handleMessage({
        chatId: String(chatId),
        chatType: message.chat?.type,
        text,
        messageId: message.message_id,
        fromUserId: message.from?.id === undefined ? undefined : String(message.from.id),
        fromUsername: message.from?.username,
      });
    } catch (error) {
      this.options.logger?.warn('telegram_command_failed', { error: String(error) });
      response = '⚠️ Error al ejecutar el comando; revisa el log.';
    }
    if (response === undefined) return;
    for (const html of responseToHtml(response))
      await this.options.client.sendHtmlToChat(String(chatId), html, this.options.token);
  }
}
