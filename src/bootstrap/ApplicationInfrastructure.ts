import { BinanceExchange } from '../exchange/BinanceAdapter';
import { TelegramService } from '../notifications/TelegramAdapter';
import { FsLogger } from '../observability/FsLogger';
import { FsStateStore } from '../persistence/FsStateStore';
import { binanceConnection } from '../config/views';
import { TradingSettings } from '../config/TradingSettings';
import type { Notifier } from '../notifications/Notifier';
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
 * (<runtime.data_dir>/state_PROD_AEGIS_STATE_JSON_<SYMBOL>.json) keeps loading after restart.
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
    dir: ctx.paths.logsDir,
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
    exchange: new BinanceExchange(logger, binanceConnection(config, secrets), {
      clockSyncIntervalMs: config.execution.clock_sync_interval_ms,
      metadataCacheTtlMs: config.execution.metadata_cache_ttl_ms,
      positionLeverageFallback: config.protection.leverage,
      prewarm: config.bot.mode === 'live',
      userDataStream: {
        enabled: config.user_data_stream.enabled,
        keepaliveIntervalMs: config.user_data_stream.keepalive_interval_ms,
      },
      accountStateMaxAgeMs: config.execution.account_state_max_age_ms,
      reconnect: {
        baseDelayMs: config.market_data.reconnect_base_delay_ms,
        maxDelayMs: config.market_data.reconnect_max_delay_ms,
        stableConnectionMs: config.market_data.stable_connection_ms,
        proactiveReconnectMs: config.market_data.proactive_reconnect_ms,
      },
    }),
    stateStore: new FsStateStore(STATE_FILE_NAME, undefined, ctx.paths.dataDir),
    notifier: new TelegramNotifier(config.telegram.notifications.trades ? telegram : null, logger),
    settings: new TradingSettings(config, {
      codeCommitSha: ctx.build.commit,
      configHash: ctx.loaded.hash,
    }),
  };
}

export type ApplicationInfrastructure = ReturnType<typeof createApplicationInfrastructure>;
