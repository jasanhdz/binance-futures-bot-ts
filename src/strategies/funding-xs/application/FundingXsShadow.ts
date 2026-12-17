/**
 * Shadow (paper) executor of the frozen funding carry `xs-7d-r1d`: the shared daily paper
 * portfolio (`src/strategies/portfolio/application/DailyPaperPortfolio.ts`, which documents
 * the timeline, idempotency and data rules) with the carry candidate, its costs and no-trade
 * band, funding handed to the strategy, and the `funding_xs_*` log events. Never sends orders.
 *
 * State: `<data_dir>/funding-xs/` (`state.json`, `days.jsonl`) and its public-data cache
 * `<data_dir>/funding-xs/market/` (1h klines from `FUNDING_XS_HISTORY_ANCHOR_DAY`, funding
 * from 14 days before the first decision day).
 */
import path from 'node:path';
import type { HistoricalMarketDataPort } from '../../../market-data/MarketData';
import type { Logger } from '../../../observability/Logger';
import { DailyPaperPortfolio } from '../../portfolio/application/DailyPaperPortfolio';
import {
  PublicDailyMarketDataSource,
  type PublicDailyMarketDataSourceOptions,
} from '../../portfolio/application/PublicDailyMarketDataSource';
import type { PaperPortfolioStore } from '../../portfolio/application/PaperPortfolioStore';
import { DAY_MS } from '../../portfolio/domain/DailyBars';
import {
  FUNDING_XS_FUNDING_HISTORY_DAYS,
  type FundingXsCandidate,
  XS_7D_R1D,
} from '../domain/FundingXsDefinition';
import type { FundingXsStrategy } from '../domain/FundingXsStrategy';

export function fundingXsDir(dataDir: string): string {
  return path.join(dataDir, 'funding-xs');
}

export class FundingXsMarketDataSource extends PublicDailyMarketDataSource {
  constructor(options: PublicDailyMarketDataSourceOptions) {
    super({ logPrefix: 'funding_xs', ...options });
  }
}

export interface FundingXsShadowOptions {
  readonly strategy: FundingXsStrategy;
  readonly source: PublicDailyMarketDataSource;
  readonly store: PaperPortfolioStore;
  readonly clock: Pick<HistoricalMarketDataPort, 'getServerTime'>;
  readonly symbols: readonly string[];
  readonly paperEquityUsdt: number;
  readonly rebalanceDelayMs: number;
  readonly logger: Logger;
  readonly candidate?: FundingXsCandidate;
  /** Daily summary sender (Telegram); absent = log only. */
  readonly notify?: (text: string) => Promise<void>;
  readonly dataGraceMs?: number;
  readonly now?: () => number;
}

export class FundingXsShadow extends DailyPaperPortfolio {
  constructor(options: FundingXsShadowOptions) {
    const candidate = options.candidate ?? XS_7D_R1D;
    super({
      ...options,
      name: 'funding_xs',
      label: 'funding-xs',
      summaryIcon: '💱',
      strategyId: 'FUNDING_XS',
      candidate: {
        id: candidate.id,
        costs: candidate.costs,
        rebalanceBand: candidate.sizing.rebalanceBand,
      },
      fundingHistoryMs: FUNDING_XS_FUNDING_HISTORY_DAYS * DAY_MS,
    });
  }
}
