import { BinanceExchange } from '../exchange/BinanceAdapter';
import { TelegramService } from '../notifications/TelegramAdapter';
import { FsLogger } from '../observability/FsLogger';
import { FsStateStore } from '../persistence/FsStateStore';
import { binanceConnection } from '../config/views';
import { TradingSettings } from '../config/TradingSettings';
import type { Notifier } from '../notifications/Notifier';
import type { AppContext } from './AppContext';
import type { Logger } from '../observability/Logger';
import { activeTestnetFaults, type TestnetFaults } from '../config/schema';
import {
  createFaultInjectingExchange,
  dropSocketsOnce,
  skewedLocalClock,
} from '../exchange/TestnetFaultInjection';
import { createWsWebSocket } from '../market-data/WsWebSocketFactory';
import { createPublicOnlyExchange } from '../exchange/PublicOnlyExchange';
import { credentialsFor, hasCredentials, type Secrets } from '../config/secrets';
import type { BotEnvironment, BotMode } from '../config/schema';

/** Shadow/off with no API credentials for the venue: never attempt signed endpoints. */
export function accountReadsDisabled(
  mode: BotMode,
  secrets: Secrets,
  environment: BotEnvironment,
): boolean {
  return mode !== 'live' && !hasCredentials(credentialsFor(secrets, environment));
}

/** Sends trade/position notifications to Telegram when `telegram.notifications.trades` is on. */
class TelegramNotifier implements Notifier {
  constructor(
    private readonly telegram: TelegramService | null,
    private readonly logger: { warn(message: string, context?: unknown): void },
  ) {}

  async sendMessage(message: string): Promise<void> {
    if (!this.telegram) return;
    try {
      await this.telegram.sendAlert(message);
    } catch (error) {
      this.logger.warn('telegram_notification_failed', { error: String(error) });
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
  // Telegram is used only when enabled in YAML and credentials exist in .env.
  const telegramEnabled =
    config.telegram.enabled && Boolean(secrets.telegram.botToken && secrets.telegram.chatId);
  // The logger forwards errors to Telegram and the Telegram client logs through the
  // logger: the sink reads the client lazily, once both exist.
  let telegram: TelegramService | null = null;
  const logger = new FsLogger({
    level: config.logging.level,
    pretty: config.logging.pretty,
    toFile: config.logging.to_file,
    retainDays: config.logging.retain_days,
    dir: ctx.paths.logsDir,
    systemErrorDedupeMs: config.telegram.system_error_dedupe_ms,
    systemErrorSink:
      telegramEnabled && config.telegram.notifications.system_errors
        ? (text) => telegram?.sendSystemLog(text) ?? Promise.resolve()
        : undefined,
  });
  telegram = telegramEnabled ? new TelegramService(secrets.telegram, logger) : null;
  const faults = config.testnet_faults;
  // The schema already rejects active faults on mainnet; this is a second, local guard.
  const faultsActive =
    config.bot.environment === 'testnet' && activeTestnetFaults(faults).length > 0;
  if (faultsActive)
    logger.warn('testnet_faults_active', { environment: config.bot.environment, ...faults });
  const binance = new BinanceExchange(logger, binanceConnection(config, secrets), {
    clockSyncIntervalMs: config.execution.clock_sync_interval_ms,
    metadataCacheTtlMs: config.execution.metadata_cache_ttl_ms,
    positionLeverageFallback: config.protection.leverage,
    prewarm: config.bot.mode === 'live',
    userDataStream: {
      enabled: config.bot.mode === 'live' && config.user_data_stream.enabled,
      keepaliveIntervalMs: config.user_data_stream.keepalive_interval_ms,
    },
    accountStateMaxAgeMs: config.execution.account_state_max_age_ms,
    reconnect: {
      baseDelayMs: config.market_data.reconnect_base_delay_ms,
      maxDelayMs: config.market_data.reconnect_max_delay_ms,
      stableConnectionMs: config.market_data.stable_connection_ms,
      proactiveReconnectMs: config.market_data.proactive_reconnect_ms,
    },
    ...(faultsActive ? testnetFaultAdapterOptions(faults, logger) : {}),
  });
  const exchange = faultsActive
    ? createFaultInjectingExchange(
        binance,
        {
          rejectNextStops: faults.reject_next_stops,
          delayStopConfirmationMs: faults.delay_stop_confirmation_ms,
        },
        logger,
      )
    : binance;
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
    telegram,
    exchange: keyless
      ? createPublicOnlyExchange(exchange, {
          paperEquityUsdt: config.execution.shadow_paper_equity_usdt,
        })
      : exchange,
    stateStore: new FsStateStore(STATE_FILE_NAME, undefined, ctx.paths.dataDir, logger),
    notifier: new TelegramNotifier(config.telegram.notifications.trades ? telegram : null, logger),
    settings: new TradingSettings(config, {
      codeCommitSha: ctx.build.commit,
      configHash: ctx.loaded.hash,
    }),
  };
}

/** Clock and socket seams of the adapter, decorated with the active testnet faults. */
function testnetFaultAdapterOptions(faults: TestnetFaults, logger: Logger) {
  return {
    ...(faults.clock_skew_ms ? { localClock: skewedLocalClock(faults.clock_skew_ms) } : {}),
    ...(faults.drop_market_ws_after_ms
      ? {
          marketDataSocketFactory: dropSocketsOnce((url) => createWsWebSocket(url), {
            afterMs: faults.drop_market_ws_after_ms,
            label: 'market_data',
            logger,
          }),
        }
      : {}),
    ...(faults.drop_user_stream_after_ms
      ? {
          userDataSocketFactory: dropSocketsOnce((url) => createWsWebSocket(url), {
            afterMs: faults.drop_user_stream_after_ms,
            label: 'user_data',
            logger,
          }),
        }
      : {}),
  };
}

export type ApplicationInfrastructure = ReturnType<typeof createApplicationInfrastructure>;
