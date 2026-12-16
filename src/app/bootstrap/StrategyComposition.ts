import { StrategyLossStateRegistry } from '../../infra/state/StrategyLossStateRegistry';
import { credentialsFor } from '../../config/secrets';
import { TradingService, type TradingServiceConfig } from '../services/TradingService';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import { composeDurableEntryCoordinator } from './DurableEntryComposition';
import { composeDurableStopCoordinator } from './DurableStopComposition';
import { composeDurableCloseCoordinator } from './DurableCloseComposition';
import { composeMicroNetLossLedger } from './MicroNetLossComposition';
import { MicroBurstProspectiveExitEventBus } from '../../strategies/micro-burst/research/MicroBurstProspectiveExitEventBus';

export function composeStrategyRuntime(infrastructure: ApplicationInfrastructure) {
  const { ctx, exchange, logger, stateStore, notifier, settings } = infrastructure;
  const { config, secrets } = ctx;
  const isTestnet = config.bot.environment === 'testnet';
  const microBurstProspectiveExit = new MicroBurstProspectiveExitEventBus();
  const lossStates = new StrategyLossStateRegistry();

  const runtimeConfig: TradingServiceConfig = {
    symbols: [...config.universe.symbols],
    tickIntervalMs: config.runtime.tick_interval_ms,
    maxTradesPerDay: config.risk.max_trades_per_day,
    tradingMode: config.runtime.trade_history_label,
  };

  const microNetLossLedger = composeMicroNetLossLedger(
    credentialsFor(secrets, config.bot.environment).apiKey,
    isTestnet,
    (signal) => exchange.getServerTimeWithSignal(signal),
  );

  const service = new TradingService(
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
    service,
    config: runtimeConfig,
    lossStates,
    microBurstProspectiveExit,
    microNetLossLedger,
  };
}
