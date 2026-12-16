import { StrategyLossStateRegistry } from '../persistence/StrategyLossStateRegistry';
import { credentialsFor } from '../config/secrets';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import { composeDurableEntryCoordinator } from './DurableEntryComposition';
import { composeDurableStopCoordinator } from './DurableStopComposition';
import { composeDurableCloseCoordinator } from './DurableCloseComposition';
import { composeMicroNetLossLedger } from './MicroNetLossComposition';
import { composeTradingRuntime, type TradingRuntimeConfig } from './TradingComposition';
import { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/research/MicroBurstProspectiveExitEventBus';

/** Durable journals, the net-loss ledger and the trading runtime for the configured venue. */
export function composeStrategyRuntime(infrastructure: ApplicationInfrastructure) {
  const { ctx, exchange, logger, stateStore, notifier, settings } = infrastructure;
  const { config, secrets } = ctx;
  const isTestnet = config.bot.environment === 'testnet';
  const microBurstProspectiveExit = new MicroBurstProspectiveExitEventBus();
  const lossStates = new StrategyLossStateRegistry();

  const runtimeConfig: TradingRuntimeConfig = {
    symbols: [...config.universe.symbols],
    tickIntervalMs: config.runtime.tick_interval_ms,
    adoptionScanIntervalMs: config.runtime.adoption_scan_interval_ms,
    supervisionConcurrency: config.runtime.supervision_concurrency,
    tradingMode: config.runtime.trade_history_label,
  };

  const microNetLossLedger = composeMicroNetLossLedger(
    credentialsFor(secrets, config.bot.environment).apiKey,
    isTestnet,
    (signal) => exchange.getServerTimeWithSignal(signal),
    undefined,
    config.risk.max_consecutive_losses,
  );

  const trading = composeTradingRuntime(
    {
      exchange,
      logger,
      state: stateStore,
      notifier,
      settings,
      strategyLossStateRegistry: lossStates,
      entryCoordinator: composeDurableEntryCoordinator(exchange, isTestnet, stateStore),
      stopCoordinator: composeDurableStopCoordinator(exchange, isTestnet),
      closeCoordinator: composeDurableCloseCoordinator(exchange, isTestnet),
      microNetLossLedger,
      microBurstProspectiveExit,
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
  };
}
