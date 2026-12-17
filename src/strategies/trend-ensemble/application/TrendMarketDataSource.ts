/**
 * Public market data of the trend-ensemble shadow: the shared daily source
 * (`src/strategies/portfolio/application/PublicDailyMarketDataSource.ts`) with the trend log
 * prefix. History starts at `HISTORY_ANCHOR_DAY` because the trend signals are stateful.
 */
import {
  PublicDailyMarketDataSource,
  type PublicDailyMarketDataSourceOptions,
} from '../../portfolio/application/PublicDailyMarketDataSource';

export {
  FUNDING_PAGE_LIMIT,
  KLINE_PAGE_LIMIT,
  type NextOpen,
  isoDay,
} from '../../portfolio/application/PublicDailyMarketDataSource';

export type TrendMarketDataSourceOptions = PublicDailyMarketDataSourceOptions;

export class TrendMarketDataSource extends PublicDailyMarketDataSource {
  constructor(options: TrendMarketDataSourceOptions) {
    super({ logPrefix: 'trend_ensemble', ...options });
  }
}
