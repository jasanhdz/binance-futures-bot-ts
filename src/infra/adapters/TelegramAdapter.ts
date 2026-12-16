export interface TelegramClientOptions {
  /** TELEGRAM_BOT_TOKEN from .env. Empty disables sending. */
  botToken: string;
  /** TELEGRAM_CHAT_ID from .env. Empty disables sending. */
  chatId: string;
}

/** Minimal Telegram Bot API client (sendMessage only). Credentials come from `secrets.ts`. */
export class TelegramService {
  private static readonly MAX_MESSAGE_LENGTH = 3900;
  private static readonly REQUEST_TIMEOUT_MS = 5000;
  private static readonly MAX_ATTEMPTS = 3;

  constructor(private readonly options: TelegramClientOptions) {}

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
      console.warn('⚠️ Telegram skipped: Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in .env');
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
        console.warn(`⚠️ Telegram API Error: ${err}`);

        // Fallback: If Markdown fails, send as plain text
        if (err.includes("can't parse entities")) {
          console.warn('⚠️ Retrying as Plain Text...');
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
          return;
        }
        throw new Error(`Telegram HTTP ${response.status}: ${err}`);
      }
    } catch (error) {
      console.error('❌ Error en Telegram Gateway:', error);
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

  async sendPlainTextToChat(chatId: string, message: string, token = this.ALERT_BOT_TOKEN) {
    if (!token || !chatId) {
      console.warn('⚠️ Telegram plain text skipped: Missing TOKEN or chatId');
      return;
    }
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: message.slice(0, TelegramService.MAX_MESSAGE_LENGTH),
          parse_mode: 'HTML',
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
    } catch (error) {
      console.error('❌ Error en Telegram Plain Text Gateway:', error);
    }
  }

  async sendSystemLog(message: string) {
    await this.send(this.ALERT_BOT_TOKEN, `🛠️ *SYSTEM LOG* 🛠️\n\n${message}`);
  }
}
