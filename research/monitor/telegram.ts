/**
 * Optional Telegram delivery of the monitor's 5-line summary. Credentials come only from
 * `src/config/secrets.ts` (`--env-file`); when they are missing the send is skipped with a
 * log line. Secret values are never logged.
 */
import { type Secrets, loadSecrets } from '../../src/config/secrets';
import { TelegramService } from '../../src/notifications/TelegramAdapter';

export interface TelegramSender {
  sendAlert(message: string): Promise<void>;
}

export type TelegramOutcome = 'sent' | 'skipped';

export async function sendSummaryToTelegram(options: {
  readonly text: string;
  readonly envFile?: string;
  readonly log: (message: string) => void;
  readonly loadSecretsImpl?: (options: { envFile?: string }) => Secrets;
  readonly senderFactory?: (botToken: string, chatId: string) => TelegramSender;
}): Promise<TelegramOutcome> {
  const secrets = (options.loadSecretsImpl ?? loadSecrets)({ envFile: options.envFile });
  const { botToken, chatId } = secrets.telegram;
  if (!botToken || !chatId) {
    options.log('telegram: TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set, skipping');
    return 'skipped';
  }
  const sender =
    options.senderFactory?.(botToken, chatId) ??
    new TelegramService(
      { botToken, chatId },
      {
        warn: (message, context) =>
          options.log(`telegram: ${message} ${JSON.stringify(context ?? {})}`),
      },
    );
  await sender.sendAlert(options.text);
  options.log('telegram: summary sent');
  return 'sent';
}
