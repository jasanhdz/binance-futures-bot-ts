/**
 * The single Telegram startup notice (alerts channel), built once the account is known.
 * Telegram failures never block the runtime.
 */
import type { Logger } from '../observability/Logger';
import type { OpenPositionSummary } from '../exchange/Exchange';
import type { Notifier } from '../notifications/Notifier';
import type { StartupIdentity } from './StartupIdentity';

export interface StartupReportDeps {
  logger: Logger;
  notifier: Pick<Notifier, 'send'>;
  /** `telegram.notifications.startup`: send the startup notice to the alerts channel. */
  startupNotice?: boolean;
  /**
   * Builds the single startup notice from what only the runtime knows (account, external
   * positions, host); the composition root adds config, version and strategy status.
   * Absent = no notice.
   */
  formatNotice?: (status: StartupStatus) => string;
}

/** Runtime facts of the startup notice. */
export interface StartupStatus {
  identity: StartupIdentity;
  account: { walletBalance?: number; equityTotal?: number; availableBalance?: number };
  /** Open positions no strategy of the bot manages (never adopted or protected). */
  externalPositions: OpenPositionSummary[];
}

export async function reportStartup(deps: StartupReportDeps, status: StartupStatus): Promise<void> {
  const { logger } = deps;
  if (deps.startupNotice === false || !deps.formatNotice) return;
  let message: string;
  try {
    message = deps.formatNotice(status);
  } catch (error) {
    logger.warn('startup_telegram_notification_failed', { error: String(error) });
    return;
  }
  void Promise.resolve()
    .then(() => deps.notifier.send('alerts', message))
    .catch((error) => {
      // Telegram is operational telemetry, not a prerequisite for trading.
      logger.warn('startup_telegram_notification_failed', { error: String(error) });
    });
}
