/**
 * Wires the funding carry (frozen `xs-7d-r1d`, shadow only): public market-data source with
 * its disk cache, paper store, shadow executor and the daily scheduler. Returns undefined
 * when the strategy is off (`strategies.funding_xs.mode` or the `bot.mode` ceiling). There is
 * no live executor for this strategy. Paths: `<runtime.data_dir>/funding-xs/`.
 */
import path from 'node:path';
import type { Logger } from '../observability/Logger';
import type { FundingXsSettings } from '../config/views';
import {
  DailyPortfolioScheduler,
  type PortfolioStrategyRuntime,
} from '../runtime/DailyPortfolioScheduler';
import {
  FUNDING_XS_HISTORY_ANCHOR_DAY,
  XS_7D_R1D,
} from '../strategies/funding-xs/domain/FundingXsDefinition';
import { FundingXsStrategy } from '../strategies/funding-xs/domain/FundingXsStrategy';
import {
  FundingXsMarketDataSource,
  FundingXsShadow,
  fundingXsDir,
} from '../strategies/funding-xs/application/FundingXsShadow';
import { PaperPortfolioStore } from '../strategies/portfolio/application/PaperPortfolioStore';
import { isHistoricalMarketDataPort } from './TrendEnsembleComposition';

export function composeFundingXsShadow(input: {
  settings: FundingXsSettings;
  exchange: unknown;
  dataDir: string;
  logger: Logger;
  notify?: (text: string) => Promise<void>;
}): PortfolioStrategyRuntime | undefined {
  const { settings, logger } = input;
  if (settings.mode === 'off') return undefined;
  if (!isHistoricalMarketDataPort(input.exchange))
    throw new Error('FUNDING_XS_EXCHANGE_PORT_MISSING: historical klines/funding not supported');
  const port = input.exchange;
  const dir = fundingXsDir(input.dataDir);
  const shadow = new FundingXsShadow({
    strategy: new FundingXsStrategy(XS_7D_R1D),
    source: new FundingXsMarketDataSource({
      port,
      dir: path.join(dir, 'market'),
      symbols: settings.symbols,
      anchorMs: Date.parse(`${FUNDING_XS_HISTORY_ANCHOR_DAY}T00:00:00Z`),
      logger,
    }),
    store: new PaperPortfolioStore(dir),
    clock: port,
    symbols: settings.symbols,
    paperEquityUsdt: settings.paperEquityUsdt,
    rebalanceDelayMs: settings.rebalanceDelayMs,
    logger,
    notify: input.notify,
  });
  const scheduler = new DailyPortfolioScheduler({
    job: { name: 'funding_xs', runDue: () => shadow.runDue(), cancel: () => shadow.cancel() },
    delayMs: settings.rebalanceDelayMs,
    logger,
  });
  return {
    name: 'funding_xs',
    mode: 'shadow',
    start: () => scheduler.start(),
    stop: () => scheduler.stop(),
    snapshot: () => ({ ...shadow.snapshot(), scheduler: scheduler.health() }),
  };
}
