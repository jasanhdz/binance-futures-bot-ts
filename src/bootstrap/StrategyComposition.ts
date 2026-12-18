import {
  comboTrendFundingSettings,
  fundingXsSettings,
  trendEnsembleSettings,
} from '../config/views';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import { type NotificationRoute, notificationChannel } from '../config/schema';
import type { TelegramChannels } from '../notifications/TelegramChannels';
import { composeTrendEnsembleShadow } from './TrendEnsembleComposition';
import { composeFundingXsShadow } from './FundingXsComposition';
import { composeComboTrendFunding } from './ComboTrendFundingComposition';
import { formatStartupNotice } from '../notifications/StartupMessage';
import { startupBannerFields, startupNoticeInput } from './StartupBanner';
import { BotRuntime } from '../runtime/BotRuntime';
import { reportStartup } from '../runtime/StartupReport';

export interface StrategyRuntimeOptions {
  /** Time since the previous recorded boot, read when the startup notice is built. */
  readonly previousBootAgoMs?: () => number | undefined;
}

/** The daily portfolio strategies and the runtime that starts and stops them. */
export function composeStrategyRuntime(
  infrastructure: ApplicationInfrastructure,
  options: StrategyRuntimeOptions = {},
) {
  const { ctx, exchange, logger, notifier } = infrastructure;
  const { config } = ctx;
  const { dataDir } = ctx.paths;
  const trendSettings = trendEnsembleSettings(config);

  // Informational portfolio messages (daily summaries, rebalances, fills) follow their
  // `telegram.notifications.*_daily_summary` route (reports by default). Risk events of trend
  // live (daily loss stop, kill switch, emergency stops, liquidation distance) go to alerts;
  // PORTFOLIO_DISABLED/PORTFOLIO_STALE of every portfolio come from the AlertMonitor (alerts).
  const channels = infrastructure.telegramChannels;
  const notifications = config.telegram.notifications;
  const trendEnsemble = composeTrendEnsembleShadow({
    settings: trendSettings,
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
  const formatNotice = (status: Parameters<typeof startupNoticeInput>[1]) =>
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

  const runtime = new BotRuntime({
    exchange,
    logger,
    portfolioStrategies,
    // Only the trend live book holds real positions of this process.
    managedSymbols: trendSettings.mode === 'live' ? trendSettings.symbols : [],
    keyless: infrastructure.keyless === true,
    reportStartup: (status) =>
      reportStartup(
        {
          logger,
          notifier,
          startupNotice: config.telegram.notifications.startup,
          formatNotice,
        },
        status,
      ),
  });

  return { runtime, trendEnsemble, fundingXs, comboTrendFunding };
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
