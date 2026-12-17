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
import { composeTradingRuntime, type TradingRuntimeConfig } from './TradingComposition';
import { composeTrendEnsembleShadow } from './TrendEnsembleComposition';
import { composeFundingXsShadow } from './FundingXsComposition';
import { composeComboTrendFunding } from './ComboTrendFundingComposition';
import { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';

/** Durable journals, the net-loss ledger and the trading runtime for the configured venue. */
export function composeStrategyRuntime(infrastructure: ApplicationInfrastructure) {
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
  };

  const microNetLossLedger = composeMicroNetLossLedger(
    credentialsFor(secrets, config.bot.environment).apiKey,
    isTestnet,
    dataDir,
    (signal) => exchange.getServerTimeWithSignal(signal),
    undefined,
    config.risk.max_consecutive_losses,
  );

  const telegram = infrastructure.telegram;
  const trendEnsemble = composeTrendEnsembleShadow({
    settings: trendEnsembleSettings(config),
    exchange,
    dataDir,
    logger,
    notify:
      telegram && config.telegram.notifications.trend_daily_summary
        ? (text) => telegram.sendAlert(text)
        : undefined,
  });

  const fundingXs = composeFundingXsShadow({
    settings: fundingXsSettings(config),
    exchange,
    dataDir,
    logger,
    notify:
      telegram && config.telegram.notifications.funding_daily_summary
        ? (text) => telegram.sendAlert(text)
        : undefined,
  });
  const comboTrendFunding = composeComboTrendFunding({
    settings: comboTrendFundingSettings(config),
    sleeveDelaysMs: [
      config.strategies.trend_ensemble.rebalance_delay_ms,
      config.strategies.funding_xs.rebalance_delay_ms,
    ],
    dataDir,
    logger,
  });
  const portfolioStrategies = [trendEnsemble, fundingXs, comboTrendFunding].filter(
    (runtime) => runtime !== undefined,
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
