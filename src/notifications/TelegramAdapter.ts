import type { Logger } from '../observability/Logger';
import { htmlToPlainText } from './TelegramHtml';

export interface TelegramClientOptions {
  /** TELEGRAM_BOT_TOKEN from .env. Empty disables sending. */
  botToken: string;
  /** TELEGRAM_CHAT_ID from .env. Empty disables sending. */
  chatId: string;
  /** Channel name used in log lines (`alerts` / `reports`); never the token or chat id. */
  channel?: string;
}

/** Logger seam: `debug` is optional so lightweight callers (research CLIs) can pass `warn` only. */
export type TelegramLogger = Pick<Logger, 'warn'> & Partial<Pick<Logger, 'debug'>>;

/**
 * Minimal Telegram Bot API client (sendMessage only). Credentials come from `secrets.ts`.
 *
 * Transport problems are logged at `warn`, never `error`: the logger forwards `error`
 * lines to Telegram, so an `error` here would loop back into a failing transport.
 */
export class TelegramService {
  private static readonly MAX_MESSAGE_LENGTH = 3900;
  private static readonly REQUEST_TIMEOUT_MS = 5000;
  private static readonly MAX_ATTEMPTS = 3;

  constructor(
    private readonly options: TelegramClientOptions,
    private readonly logger: TelegramLogger,
  ) {}

  /** Log context without secrets: the channel name only. */
  private get logContext(): Record<string, unknown> {
    return this.options.channel ? { channel: this.options.channel } : {};
  }

  /** Removes the bot token from any text that is about to be logged (fetch errors may echo the URL). */
  private redact(text: string): string {
    const token = this.options.botToken;
    return token ? text.split(token).join('<redacted>') : text;
  }

  get botToken(): string {
    return this.options.botToken;
  }

  get isConfigured(): boolean {
    return Boolean(this.options.botToken && this.options.chatId);
  }

  private get ALERT_BOT_TOKEN(): string {
    return this.options.botToken;
  }

  private get CHAT_ID(): string {
    return this.options.chatId;
  }

  static escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  static formatForTelegram(message: string): string {
    return TelegramService.escapeHtml(message)
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/`([^`\n]+)`/g, '<code>$1</code>');
  }

  private async send(token: string, message: string) {
    if (!token || !this.CHAT_ID) {
      this.logger.warn('telegram_send_skipped_not_configured', this.logContext);
      return;
    }

    const url = `https://api.telegram.org/bot${token}/sendMessage`;

    const formattedMessage = TelegramService.formatForTelegram(message);
    const messageTooLong = formattedMessage.length > TelegramService.MAX_MESSAGE_LENGTH;
    const finalMessage = messageTooLong
      ? `${message.slice(0, TelegramService.MAX_MESSAGE_LENGTH - 16)}\n[message truncated]`
      : formattedMessage;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TelegramService.REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.CHAT_ID,
          text: finalMessage,
          ...(messageTooLong ? {} : { parse_mode: 'HTML' }),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const err = await response.text();
        this.logger.warn('telegram_api_error', {
          ...this.logContext,
          status: response.status,
          error: this.redact(err),
        });

        // Fallback: If Markdown fails, send as plain text
        if (err.includes("can't parse entities")) {
          this.logger.warn('telegram_retrying_as_plain_text', this.logContext);
          const fallbackController = new AbortController();
          const fallbackTimeoutId = setTimeout(
            () => fallbackController.abort(),
            TelegramService.REQUEST_TIMEOUT_MS,
          );
          let fallback: Response;
          try {
            fallback = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: this.CHAT_ID,
                text: message.replace(/\*\*/g, ''),
              }),
              signal: fallbackController.signal,
            });
          } finally {
            clearTimeout(fallbackTimeoutId);
          }
          if (!fallback.ok) throw new Error(`Telegram HTTP ${fallback.status}`);
          this.logger.debug?.('telegram_sent', { ...this.logContext, plainText: true });
          return;
        }
        throw new Error(`Telegram HTTP ${response.status}: ${this.redact(err)}`);
      }
      // Delivery evidence without content (the text may hold balances/positions).
      this.logger.debug?.('telegram_sent', this.logContext);
    } catch (error) {
      this.logger.warn('telegram_send_failed', {
        ...this.logContext,
        error: this.redact(String(error)),
      });
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async sendAlert(message: string) {
    let lastError: unknown;
    for (let attempt = 1; attempt <= TelegramService.MAX_ATTEMPTS; attempt++) {
      try {
        await this.send(this.ALERT_BOT_TOKEN, message);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < TelegramService.MAX_ATTEMPTS) continue;
      }
    }
    throw lastError;
  }

  /**
   * Command reply to one chat, already in Telegram HTML. A reply Telegram cannot parse, or
   * one over the length limit, is sent once more as plain text (tags dropped, truncated).
   * Never throws: failures are logged (`telegram_command_reply_failed`).
   */
  /**
   * Registers the command menu shown by Telegram clients (the "Menú" button and the `/`
   * suggestions) for one chat (`BotCommandScopeChat`), so only that chat sees it.
   * Throws on transport/API errors; the token never appears in the error.
   */
  async setMyCommandsForChat(
    chatId: string,
    commands: readonly { command: string; description: string }[],
    token = this.ALERT_BOT_TOKEN,
  ): Promise<void> {
    if (!token || !chatId) throw new Error('telegram_not_configured');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TelegramService.REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commands, scope: { type: 'chat', chat_id: chatId } }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`setMyCommands HTTP ${response.status}`);
    } catch (error) {
      throw new Error(String(error).split(token).join('<redacted>'), { cause: error });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async sendHtmlToChat(chatId: string, html: string, token = this.ALERT_BOT_TOKEN): Promise<void> {
    if (!token || !chatId) {
      this.logger.warn('telegram_command_reply_skipped_not_configured', this.logContext);
      return;
    }
    const plain = (): string => htmlToPlainText(html).slice(0, TelegramService.MAX_MESSAGE_LENGTH);
    const post = async (body: Record<string, unknown>): Promise<Response> => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), TelegramService.REQUEST_TIMEOUT_MS);
      try {
        return await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, ...body }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }
    };
    try {
      if (html.length <= TelegramService.MAX_MESSAGE_LENGTH) {
        const response = await post({ text: html, parse_mode: 'HTML' });
        if (response.ok) return;
        const error = await response.text();
        if (!error.includes("can't parse entities"))
          throw new Error(`Telegram HTTP ${response.status}: ${this.redact(error)}`);
        this.logger.warn('telegram_command_reply_retry_plain_text', this.logContext);
      }
      const fallback = await post({ text: plain() });
      if (!fallback.ok) throw new Error(`Telegram HTTP ${fallback.status}`);
    } catch (error) {
      this.logger.warn('telegram_command_reply_failed', {
        ...this.logContext,
        error: this.redact(String(error)),
      });
    }
  }

  async sendSystemLog(message: string) {
    await this.send(this.ALERT_BOT_TOKEN, `🛠️ *SYSTEM LOG* 🛠️\n\n${message}`);
  }
}
