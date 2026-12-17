/**
 * Wires the trend-ensemble shadow (paper portfolio of the frozen `ens-1d-LS`): public
 * market-data source with its disk cache, paper store, executor and the daily scheduler.
 * Returns undefined when the strategy is off (`strategies.trend_ensemble.mode` or the
 * `bot.mode` ceiling). Paths: `<runtime.data_dir>/trend-ensemble/`.
 */
import path from 'node:path';
import type { HistoricalMarketDataPort } from '../market-data/MarketData';
import type { Logger } from '../observability/Logger';
import type { TrendEnsembleSettings } from '../config/views';
import {
  DailyPortfolioScheduler,
  type PortfolioStrategyRuntime,
} from '../runtime/DailyPortfolioScheduler';
import {
  ENS_1D_LS,
  HISTORY_ANCHOR_DAY,
} from '../strategies/trend-ensemble/domain/TrendEnsembleDefinition';
import { TrendEnsembleStrategy } from '../strategies/trend-ensemble/domain/TrendEnsembleStrategy';
import { TrendEnsembleShadow } from '../strategies/trend-ensemble/application/TrendEnsembleShadow';
import { TrendMarketDataSource } from '../strategies/trend-ensemble/application/TrendMarketDataSource';
import { TrendPaperStore } from '../strategies/trend-ensemble/application/TrendPaperStore';

export function trendEnsembleDir(dataDir: string): string {
  return path.join(dataDir, 'trend-ensemble');
}

export function isHistoricalMarketDataPort(value: unknown): value is HistoricalMarketDataPort {
  const port = value as Partial<HistoricalMarketDataPort> | null;
  return (
    typeof port?.getServerTime === 'function' &&
    typeof port.getKlinesRange === 'function' &&
    typeof port.getFundingRateHistory === 'function'
  );
}

export function composeTrendEnsembleShadow(input: {
  settings: TrendEnsembleSettings;
  exchange: unknown;
  dataDir: string;
  logger: Logger;
  notify?: (text: string) => Promise<void>;
}): PortfolioStrategyRuntime | undefined {
  const { settings, logger } = input;
  if (settings.mode === 'off') return undefined;
  if (!isHistoricalMarketDataPort(input.exchange))
    throw new Error(
      'TREND_ENSEMBLE_EXCHANGE_PORT_MISSING: historical klines/funding not supported',
    );
  const port = input.exchange;
  const dir = trendEnsembleDir(input.dataDir);
  const strategy = new TrendEnsembleStrategy(ENS_1D_LS);
  const shadow = new TrendEnsembleShadow({
    strategy,
    source: new TrendMarketDataSource({
      port,
      dir: path.join(dir, 'market'),
      symbols: settings.symbols,
      anchorMs: Date.parse(`${HISTORY_ANCHOR_DAY}T00:00:00Z`),
      logger,
    }),
    store: new TrendPaperStore(dir),
    clock: port,
    symbols: settings.symbols,
    paperEquityUsdt: settings.paperEquityUsdt,
    rebalanceDelayMs: settings.rebalanceDelayMs,
    logger,
    notify: input.notify,
  });
  const scheduler = new DailyPortfolioScheduler({
    job: { name: 'trend_ensemble', runDue: () => shadow.runDue(), cancel: () => shadow.cancel() },
    delayMs: settings.rebalanceDelayMs,
    logger,
  });
  return {
    name: 'trend_ensemble',
    start: () => scheduler.start(),
    stop: () => scheduler.stop(),
    snapshot: () => ({ ...shadow.snapshot(), scheduler: scheduler.health() }),
  };
}
