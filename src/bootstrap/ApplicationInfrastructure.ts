import { BinanceExchange } from '../exchange/BinanceAdapter';
import {
  TelegramChannels,
  resolveTelegramChannels,
  type TelegramChannel,
} from '../notifications/TelegramChannels';
import { FsLogger } from '../observability/FsLogger';
import { migrateStateLayout } from './StateComposition';
import { binanceConnection } from '../config/views';
import type { Notifier } from '../notifications/Notifier';
import type { AppContext } from './AppContext';
import type { Logger } from '../observability/Logger';
import { activeTestnetFaults } from '../config/schema';
import { skewedLocalClock } from '../exchange/TestnetFaultInjection';
import { createPublicOnlyExchange } from '../exchange/PublicOnlyExchange';
import { credentialsFor, hasCredentials, type Secrets } from '../config/secrets';
import type { BotEnvironment, BotMode, BotConfig } from '../config/schema';
import { notificationChannel } from '../config/schema';

/** Shadow/off with no API credentials for the venue: never attempt signed endpoints. */
export function accountReadsDisabled(
  mode: BotMode,
  secrets: Secrets,
  environment: BotEnvironment,
): boolean {
  return mode !== 'live' && !hasCredentials(credentialsFor(secrets, environment));
}

/**
 * Routes bot notifications to the two Telegram channels: alerts (needs attention) always to
 * the alerts bot, raw text to an explicit channel. Delivery failures are logged, never
 * thrown into trading code.
 */
export class TelegramNotifier implements Notifier {
  constructor(
    private readonly channels: TelegramChannels,
    private readonly logger: { warn(message: string, context?: unknown): void },
  ) {}

  async sendAlert(title: string, body: string): Promise<void> {
    await this.send('alerts', `⚠️ ${title}\n${body}`);
  }

  async send(channel: TelegramChannel, message: string): Promise<void> {
    try {
      await this.channels.send(channel, message);
    } catch (error) {
      this.logger.warn('telegram_notification_failed', { channel, error: String(error) });
    }
  }
}

/**
 * Builds both Telegram channels and logs, once, which mode is active (never a value):
 * a disabled Telegram used to be completely silent, which hid a missing env file.
 */
export function createTelegramChannels(
  config: Pick<BotConfig, 'telegram'>,
  secrets: Secrets,
  logger: Logger,
): TelegramChannels {
  const resolved = resolveTelegramChannels(secrets.telegram);
  const envFile = secrets.source
    ? { envFile: secrets.source.envFile, envFileFound: secrets.source.envFileFound }
    : {};
  if (secrets.source?.explicit && !secrets.source.envFileFound)
    logger.warn('env_file_not_found', {
      envFile: secrets.source.envFile,
      effect: 'only the process environment is used (no Binance keys, no Telegram)',
    });
  if (!config.telegram.enabled) {
    logger.info('telegram_channels', { enabled: false, reason: 'telegram.enabled=false' });
    return TelegramChannels.disabled();
  }
  if (!resolved.alerts) {
    logger.warn('telegram_channels', {
      enabled: false,
      reason: 'TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID missing: no Telegram message will be sent',
      ...envFile,
    });
    return TelegramChannels.disabled();
  }
  if (resolved.reportsPartiallyConfigured)
    logger.warn('telegram_reports_partially_configured', {
      reason: 'set both TELEGRAM_REPORTS_BOT_TOKEN and TELEGRAM_REPORTS_CHAT_ID',
      effect: 'reports go to the alerts channel',
    });
  logger.info('telegram_channels', {
    enabled: true,
    alerts: 'configured',
    reports: resolved.reportsMode,
    trendDailySummary: notificationChannel(config.telegram.notifications.trend_daily_summary),
    fundingDailySummary: notificationChannel(config.telegram.notifications.funding_daily_summary),
    comboDailySummary: notificationChannel(config.telegram.notifications.combo_daily_summary),
    startup: config.telegram.notifications.startup ? 'alerts' : 'off',
    systemErrors: config.telegram.notifications.system_errors ? 'alerts' : 'off',
  });
  return TelegramChannels.fromSecrets(secrets.telegram, logger);
}

export function createApplicationInfrastructure(ctx: AppContext) {
  const { config, secrets } = ctx;
  // The logger forwards errors to Telegram (alerts channel) and the Telegram clients log
  // through the logger: the sink reads the channels lazily, once both exist.
  let channels: TelegramChannels | null = null;
  const logger = new FsLogger({
    level: config.logging.level,
    pretty: config.logging.pretty,
    toFile: config.logging.to_file,
    retainDays: config.logging.retain_days,
    dir: ctx.paths.logsDir,
    systemErrorDedupeMs: config.telegram.system_error_dedupe_ms,
    systemErrorSink: config.telegram.notifications.system_errors
      ? (text) => channels?.alerts?.sendSystemLog(text) ?? Promise.resolve()
      : undefined,
  });
  // Telegram is used only when enabled in YAML and credentials exist in .env.
  channels = createTelegramChannels(config, secrets, logger);
  const telegram = channels.alerts;
  // Layout migration first: nothing else has opened data_dir/logs_dir yet.
  migrateStateLayout(ctx.paths, logger);
  const faults = config.testnet_faults;
  // The schema already rejects active faults on mainnet; this is a second, local guard.
  const faultsActive =
    config.bot.environment === 'testnet' && activeTestnetFaults(faults).length > 0;
  if (faultsActive)
    logger.warn('testnet_faults_active', { environment: config.bot.environment, ...faults });
  const binance = new BinanceExchange(logger, binanceConnection(config, secrets), {
    clockSyncIntervalMs: config.execution.clock_sync_interval_ms,
    metadataCacheTtlMs: config.execution.metadata_cache_ttl_ms,
    ...(faultsActive && faults.clock_skew_ms
      ? { localClock: skewedLocalClock(faults.clock_skew_ms) }
      : {}),
  });
  // Shadow/off without API keys: public market data only, a local paper account for the rest.
  const keyless = accountReadsDisabled(config.bot.mode, secrets, config.bot.environment);
  if (keyless)
    logger.info('account_reads_disabled_no_credentials', {
      mode: config.bot.mode,
      environment: config.bot.environment,
      paperEquityUsdt: config.execution.shadow_paper_equity_usdt,
    });
  return {
    ctx,
    logger,
    /** Alerts channel client (health alerts, commands, banner); null when disabled. */
    telegram,
    telegramChannels: channels,
    /** Public-only exchange: the startup notice says "sin llaves" instead of a paper wallet. */
    keyless,
    exchange: keyless
      ? createPublicOnlyExchange(binance, {
          paperEquityUsdt: config.execution.shadow_paper_equity_usdt,
        })
      : binance,
    notifier: new TelegramNotifier(channels, logger),
  };
}

export type ApplicationInfrastructure = ReturnType<typeof createApplicationInfrastructure>;
