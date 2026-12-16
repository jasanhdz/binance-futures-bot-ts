import { BinanceExchange } from '../../infra/adapters/BinanceAdapter';
import { TelegramService } from '../../infra/adapters/TelegramAdapter';
import { FsLogger } from '../../infra/logging/FsLogger';
import { FsStateStore } from '../../infra/logging/FsStateStore';
import { binanceConnection } from '../../config/views';
import { TradingSettings } from '../config/TradingSettings';
import type { Notifier } from '../ports/Notifier';
import type { AppContext } from './AppContext';

/** Sends trade/position notifications to Telegram when `telegram.notifications.trades` is on. */
class TelegramNotifier implements Notifier {
  constructor(
    private readonly telegram: TelegramService | null,
    private readonly logger: { error(message: string, context?: unknown): void },
  ) {}

  async sendMessage(message: string): Promise<void> {
    if (!this.telegram) return;
    try {
      await this.telegram.sendAlert(message);
    } catch (error) {
      this.logger.error('telegram_notification_failed', { error: String(error) });
    }
  }

  async sendAlert(title: string, body: string): Promise<void> {
    await this.sendMessage(`⚠️ ${title}\n${body}`);
  }
}

/**
 * Historical state file name. Kept unchanged so existing per-symbol state
 * (data/state_PROD_AEGIS_STATE_JSON_<SYMBOL>.json) keeps loading after restart.
 */
const STATE_FILE_NAME = 'aegis_state.json';

export function createApplicationInfrastructure(ctx: AppContext) {
  const { config, secrets } = ctx;
  const telegramClient = new TelegramService(secrets.telegram);
  // Telegram is used only when enabled in YAML and credentials exist in .env.
  const telegram = config.telegram.enabled && telegramClient.isConfigured ? telegramClient : null;
  const logger = new FsLogger({
    level: config.logging.level,
    pretty: config.logging.pretty,
    toFile: config.logging.to_file,
    retainDays: config.logging.retain_days,
    systemErrorDedupeMs: config.telegram.system_error_dedupe_ms,
    systemErrorSink:
      telegram && config.telegram.notifications.system_errors
        ? (text) => telegram.sendSystemLog(text)
        : undefined,
  });
  return {
    ctx,
    logger,
    telegram,
    exchange: new BinanceExchange(logger, binanceConnection(config, secrets)),
    stateStore: new FsStateStore(STATE_FILE_NAME),
    notifier: new TelegramNotifier(config.telegram.notifications.trades ? telegram : null, logger),
    settings: new TradingSettings(config, {
      codeCommitSha: ctx.build.commit,
      configHash: ctx.loaded.hash,
    }),
  };
}

export type ApplicationInfrastructure = ReturnType<typeof createApplicationInfrastructure>;
