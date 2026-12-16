import { CONFIG } from '../../infra/config/environment';
import { StrategyLossStateRegistry } from '../../infra/state/StrategyLossStateRegistry';
import { TradingService, type TradingServiceConfig } from '../services/TradingService';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import { composeDurableEntryCoordinator } from './DurableEntryComposition';
import { composeDurableStopCoordinator } from './DurableStopComposition';
import { composeDurableCloseCoordinator } from './DurableCloseComposition';
import { composeMicroNetLossLedger } from './MicroNetLossComposition';
import { MicroBurstProspectiveExitEventBus } from '../../strategies/micro-burst/research/MicroBurstProspectiveExitEventBus';

export function composeStrategyRuntime(infrastructure: ApplicationInfrastructure) {
  const { exchange, logger, stateStore, notifier, configManager } = infrastructure;
  const microBurstProspectiveExit = new MicroBurstProspectiveExitEventBus();

  const lossStates = new StrategyLossStateRegistry();

  const symbols = configManager.getUniverseSymbols();
  if (symbols.length === 0) {
    throw new Error('STARTUP_NO_ACTIVE_SYMBOLS: configure universe.symbols in the YAML config');
  }

  const config: TradingServiceConfig = {
    symbols,
    tickIntervalMs: configManager.system.tick_interval_ms ?? 10_000,
    maxTradesPerDay: configManager.getRiskConfig().maxTradesPerDay,
    tradingMode: CONFIG.TRADING_MODE,
  };

  const service = new TradingService(
    {
      exchange,
      logger,
      state: stateStore,
      notifier,
      configManager,
      strategyLossStateRegistry: lossStates,
      entryCoordinator: composeDurableEntryCoordinator(exchange, CONFIG.IS_TESTNET, stateStore),
      stopCoordinator: composeDurableStopCoordinator(exchange, CONFIG.IS_TESTNET),
      closeCoordinator: composeDurableCloseCoordinator(exchange, CONFIG.IS_TESTNET),
      microNetLossLedger: composeMicroNetLossLedger(
        CONFIG.API_KEY,
        CONFIG.IS_TESTNET,
        undefined,
        (signal) => exchange.getServerTimeWithSignal(signal),
      ),
      microBurstProspectiveExit,
    },
    config,
  );

  return { service, config, lossStates, microBurstProspectiveExit };
}
