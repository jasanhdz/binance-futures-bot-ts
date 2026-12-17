import {
  comboTrendFundingSettings,
  decisionBlackBoxSettings,
  fundingXsSettings,
  trendEnsembleSettings,
} from '../config/views';
import { StrategyLossStateRegistry } from '../persistence/StrategyLossStateRegistry';
import { credentialsFor } from '../config/secrets';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import { composeDurableEntryCoordinator } from './DurableEntryComposition';
import { composeDurableStopCoordinator } from './DurableStopComposition';
import { composeDurableCloseCoordinator } from './DurableCloseComposition';
import { composeMicroNetLossLedger } from './MicroNetLossComposition';
import { type NotificationRoute, notificationChannel } from '../config/schema';
import type { TelegramChannels } from '../notifications/TelegramChannels';
import { composeTradingRuntime, type TradingRuntimeConfig } from './TradingComposition';
import { composeTrendEnsembleShadow } from './TrendEnsembleComposition';
import { composeFundingXsShadow } from './FundingXsComposition';
import { composeComboTrendFunding } from './ComboTrendFundingComposition';
import { formatStartupNotice } from '../notifications/StartupMessage';
import { startupBannerFields, startupNoticeInput } from './StartupBanner';
import { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';

export interface StrategyRuntimeOptions {
  /** Time since the previous recorded boot, read when the startup notice is built. */
  readonly previousBootAgoMs?: () => number | undefined;
}

/** Durable journals, the net-loss ledger and the trading runtime for the configured venue. */
export function composeStrategyRuntime(
  infrastructure: ApplicationInfrastructure,
  options: StrategyRuntimeOptions = {},
) {
  const { ctx, exchange, logger, stateStore, notifier, settings } = infrastructure;
  const { config, secrets } = ctx;
  const isTestnet = config.bot.environment === 'testnet';
  const microBurstProspectiveExit = new MicroBurstProspectiveExitEventBus();
  const { dataDir } = ctx.paths;
  const lossStates = new StrategyLossStateRegistry(dataDir);

  const runtimeConfig: TradingRuntimeConfig = {
    symbols: [...config.universe.symbols],
    paths: ctx.paths,
    snapshotResyncSpacingMs: config.market_data.snapshot_resync_spacing_ms,
    bookMaxLevelsPerSide: config.market_data.book_max_levels_per_side,
    tickIntervalMs: config.runtime.tick_interval_ms,
    adoptionScanIntervalMs: config.runtime.adoption_scan_interval_ms,
    supervisionConcurrency: config.runtime.supervision_concurrency,
    tradingMode: config.runtime.trade_history_label,
    decisionBlackBox: decisionBlackBoxSettings(config),
    startupNotice: config.telegram.notifications.startup,
  };

  const microNetLossLedger = composeMicroNetLossLedger(
    credentialsFor(secrets, config.bot.environment).apiKey,
    isTestnet,
    dataDir,
    (signal) => exchange.getServerTimeWithSignal(signal),
    undefined,
    config.risk.max_consecutive_losses,
  );

  // Informational portfolio messages (daily summaries, rebalances, fills) follow their
  // `telegram.notifications.*_daily_summary` route (reports by default). Risk events of trend
  // live (daily loss stop, kill switch, emergency stops, liquidation distance) go to alerts;
  // PORTFOLIO_DISABLED/PORTFOLIO_STALE of every portfolio come from the AlertMonitor (alerts).
  const channels = infrastructure.telegramChannels;
  const notifications = config.telegram.notifications;
  const trendEnsemble = composeTrendEnsembleShadow({
    settings: trendEnsembleSettings(config),
    exchange,
    dataDir,
    logger,
    notify: routedSender(channels, notifications.trend_daily_summary),
    alert: channels.isConfigured('alerts') ? (text) => channels.send('alerts', text) : undefined,
  });

  const fundingXs = composeFundingXsShadow({
    settings: fundingXsSettings(config),
    exchange,
    dataDir,
    logger,
    notify: routedSender(channels, notifications.funding_daily_summary),
  });
  const comboTrendFunding = composeComboTrendFunding({
    settings: comboTrendFundingSettings(config),
    sleeveDelaysMs: [
      config.strategies.trend_ensemble.rebalance_delay_ms,
      config.strategies.funding_xs.rebalance_delay_ms,
    ],
    dataDir,
    logger,
    notify: routedSender(channels, notifications.combo_daily_summary),
  });
  const portfolioStrategies = [trendEnsemble, fundingXs, comboTrendFunding].filter(
    (runtime) => runtime !== undefined,
  );
  runtimeConfig.formatStartupNotice = (status) =>
    formatStartupNotice(
      startupNoticeInput(startupBannerFields(ctx), status, {
        keyless: infrastructure.keyless === true,
        previousBootAgoMs: options.previousBootAgoMs?.(),
        portfolios: {
          trend: trendEnsemble?.snapshot(),
          funding: fundingXs?.snapshot(),
          combo: comboTrendFunding?.snapshot(),
        },
      }),
    );

  const trading = composeTradingRuntime(
    {
      exchange,
      logger,
      state: stateStore,
      notifier,
      settings,
      strategyLossStateRegistry: lossStates,
      entryCoordinator: composeDurableEntryCoordinator(
        exchange,
        isTestnet,
        stateStore,
        dataDir,
        logger,
      ),
      stopCoordinator: composeDurableStopCoordinator(exchange, isTestnet, dataDir, logger),
      closeCoordinator: composeDurableCloseCoordinator(
        exchange,
        isTestnet,
        dataDir,
        logger,
        (title, body) => notifier.sendAlert(title, body),
      ),
      microNetLossLedger,
      microBurstProspectiveExit,
      portfolioStrategies,
    },
    runtimeConfig,
  );

  return {
    runtime: trading.runtime,
    trading,
    config: runtimeConfig,
    lossStates,
    microBurstProspectiveExit,
    microNetLossLedger,
    trendEnsemble,
    fundingXs,
    comboTrendFunding,
  };
}

/**
 * Sender for a routed informational family (`reports | alerts | off`), or undefined when the
 * route is off or its channel is not configured (no Telegram).
 */
export function routedSender(
  channels: Pick<TelegramChannels, 'isConfigured' | 'send'>,
  route: NotificationRoute,
): ((text: string) => Promise<void>) | undefined {
  const channel = notificationChannel(route);
  if (channel === 'off' || !channels.isConfigured(channel)) return undefined;
  return (text) => channels.send(channel, text);
}
