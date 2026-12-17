/**
 * Optional Telegram delivery of the monitor's 5-line summary on the REPORTS channel
 * (TELEGRAM_REPORTS_BOT_TOKEN/TELEGRAM_REPORTS_CHAT_ID, falling back to the alerts bot
 * TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID when they are missing), resolved by the shared
 * `resolveTelegramChannels` so one env file with both sets of variables works for the bot and
 * this CLI. Credentials come only from `src/config/secrets.ts` (`--env-file`); when they are
 * missing the send is skipped with a log line. Secret values are never logged.
 */
import { type Secrets, loadSecrets } from '../../src/config/secrets';
import { TelegramService } from '../../src/notifications/TelegramAdapter';
import {
  type ReportsChannelMode,
  resolveTelegramChannels,
} from '../../src/notifications/TelegramChannels';

export interface TelegramSender {
  sendAlert(message: string): Promise<void>;
}

export type TelegramOutcome = 'sent' | 'skipped';

export async function sendSummaryToTelegram(options: {
  readonly text: string;
  readonly envFile?: string;
  readonly log: (message: string) => void;
  readonly loadSecretsImpl?: (options: { envFile?: string }) => Secrets;
  readonly senderFactory?: (
    botToken: string,
    chatId: string,
    mode: ReportsChannelMode,
  ) => TelegramSender;
}): Promise<TelegramOutcome> {
  const secrets = (options.loadSecretsImpl ?? loadSecrets)({ envFile: options.envFile });
  const { reports, reportsMode } = resolveTelegramChannels(secrets.telegram);
  if (!reports) {
    options.log(
      'telegram: neither TELEGRAM_REPORTS_BOT_TOKEN/TELEGRAM_REPORTS_CHAT_ID nor TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID set, skipping',
    );
    return 'skipped';
  }
  const sender =
    options.senderFactory?.(reports.botToken, reports.chatId, reportsMode) ??
    new TelegramService(
      { ...reports, channel: 'reports' },
      {
        warn: (message, context) =>
          options.log(`telegram: ${message} ${JSON.stringify(context ?? {})}`),
      },
    );
  await sender.sendAlert(options.text);
  options.log(
    `telegram: summary sent (reports channel${reportsMode === 'fallback_to_alerts' ? ', fallback to the alerts bot' : ''})`,
  );
  return 'sent';
}
