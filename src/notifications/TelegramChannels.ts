/**
 * Two Telegram channels with distinct roles (owner decision):
 *
 *   alerts  - "Monitor" bot (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID): only what needs attention -
 *             health alerts, forwarded errors, startup notice, risk halts, symbol blocks, kill
 *             switches, unprotected positions, stop failures. It also receives /commands.
 *   reports - "Logs" bot (TELEGRAM_REPORTS_BOT_TOKEN / TELEGRAM_REPORTS_CHAT_ID, optional):
 *             informational - entries, exits, fills, rebalances, daily summaries of the
 *             trend/funding-xs/combo portfolios, weekly/monthly reports. Without those
 *             variables reports go to the alerts channel.
 *
 * Shared API for every sender (bot runtime and research/ops CLIs):
 *
 *   const channels = TelegramChannels.fromSecrets(secrets.telegram, logger);
 *   await channels.send('reports', text);   // throws on delivery failure
 *
 * Credentials come only from `src/config/secrets.ts`; nothing here ever logs them.
 */
import type { Secrets, TelegramBotCredentials } from '../config/secrets';
import { TelegramService, type TelegramLogger } from './TelegramAdapter';

export type TelegramChannel = 'alerts' | 'reports';

/** Where `reports` messages go: their own bot, the alerts bot (fallback) or nowhere. */
export type ReportsChannelMode = 'dedicated' | 'fallback_to_alerts' | 'disabled';

export interface ResolvedTelegramChannels {
  /** Alerts credentials, or null when TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID are incomplete. */
  readonly alerts: TelegramBotCredentials | null;
  /** Effective reports credentials (dedicated or the alerts ones), or null. */
  readonly reports: TelegramBotCredentials | null;
  readonly reportsMode: ReportsChannelMode;
  /** Exactly one of TELEGRAM_REPORTS_BOT_TOKEN / TELEGRAM_REPORTS_CHAT_ID is set (ignored). */
  readonly reportsPartiallyConfigured: boolean;
}

const complete = (credentials: TelegramBotCredentials): TelegramBotCredentials | null =>
  credentials.botToken && credentials.chatId
    ? { botToken: credentials.botToken, chatId: credentials.chatId }
    : null;

/** Pure resolution of both channels from the secrets (no I/O). */
export function resolveTelegramChannels(telegram: Secrets['telegram']): ResolvedTelegramChannels {
  const alerts = complete(telegram);
  const dedicated = complete(telegram.reports);
  const reportsPartiallyConfigured =
    !dedicated && Boolean(telegram.reports.botToken || telegram.reports.chatId);
  if (dedicated)
    return { alerts, reports: dedicated, reportsMode: 'dedicated', reportsPartiallyConfigured };
  return {
    alerts,
    reports: alerts,
    reportsMode: alerts ? 'fallback_to_alerts' : 'disabled',
    reportsPartiallyConfigured,
  };
}

/** Port used by senders that only need to route a text to a channel. */
export interface TelegramChannelSender {
  send(channel: TelegramChannel, message: string): Promise<void>;
}

export class TelegramChannels implements TelegramChannelSender {
  constructor(
    /** Alerts client; null when not configured. */
    readonly alerts: TelegramService | null,
    /** Reports client (may be the same object as `alerts` in fallback mode); null when none. */
    readonly reports: TelegramService | null,
    readonly reportsMode: ReportsChannelMode,
  ) {}

  static fromSecrets(telegram: Secrets['telegram'], logger: TelegramLogger): TelegramChannels {
    const resolved = resolveTelegramChannels(telegram);
    const alerts = resolved.alerts
      ? new TelegramService({ ...resolved.alerts, channel: 'alerts' }, logger)
      : null;
    const reports =
      resolved.reportsMode === 'dedicated' && resolved.reports
        ? new TelegramService({ ...resolved.reports, channel: 'reports' }, logger)
        : alerts;
    return new TelegramChannels(alerts, reports, resolved.reportsMode);
  }

  /** A disabled pair (telegram.enabled=false or no credentials). */
  static disabled(): TelegramChannels {
    return new TelegramChannels(null, null, 'disabled');
  }

  isConfigured(channel: TelegramChannel): boolean {
    return this.client(channel) !== null;
  }

  client(channel: TelegramChannel): TelegramService | null {
    return channel === 'alerts' ? this.alerts : this.reports;
  }

  /** Sends to the channel (retried by TelegramService); a no-op when it is not configured. */
  async send(channel: TelegramChannel, message: string): Promise<void> {
    await this.client(channel)?.sendAlert(message);
  }
}
