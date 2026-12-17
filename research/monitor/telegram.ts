/**
 * Thin wrapper used by the research/ops CLIs (monthly candidate monitor, weekly shadow
 * summary) to deliver a text on the REPORTS channel through the shared
 * `TelegramChannels` (TELEGRAM_REPORTS_BOT_TOKEN/TELEGRAM_REPORTS_CHAT_ID, falling back to the
 * alerts bot TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID when they are missing). Credentials come
 * only from `src/config/secrets.ts` (`--env-file`); when no channel is configured the send is
 * skipped with a log line. Secret values are never logged.
 */
import { type Secrets, loadSecrets } from '../../src/config/secrets';
import { TelegramChannels } from '../../src/notifications/TelegramChannels';

export type TelegramOutcome = 'sent' | 'skipped';

export async function sendReportToTelegram(options: {
  readonly text: string;
  readonly envFile?: string;
  readonly log: (message: string) => void;
  /** What is sent, for the log line (e.g. "weekly summary"). */
  readonly what?: string;
  readonly loadSecretsImpl?: (options: { envFile?: string }) => Secrets;
}): Promise<TelegramOutcome> {
  const secrets = (options.loadSecretsImpl ?? loadSecrets)({ envFile: options.envFile });
  const channels = TelegramChannels.fromSecrets(secrets.telegram, {
    warn: (message, context) =>
      options.log(`telegram: ${message} ${JSON.stringify(context ?? {})}`),
  });
  if (!channels.isConfigured('reports')) {
    options.log(
      'telegram: neither TELEGRAM_REPORTS_BOT_TOKEN/TELEGRAM_REPORTS_CHAT_ID nor TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID set, skipping',
    );
    return 'skipped';
  }
  await channels.send('reports', options.text);
  options.log(
    `telegram: ${options.what ?? 'summary'} sent (reports channel${channels.reportsMode === 'fallback_to_alerts' ? ', fallback to the alerts bot' : ''})`,
  );
  return 'sent';
}

/** Name used by the monthly candidate monitor. */
export const sendSummaryToTelegram = sendReportToTelegram;
