/**
 * Shadow (paper) executor of the frozen trend ensemble `ens-1d-LS`: the shared daily paper
 * portfolio (`src/strategies/portfolio/application/DailyPaperPortfolio.ts`, which documents
 * the timeline, idempotency and data rules) with the trend candidate, its costs and no-trade
 * band, and the `trend_ensemble_*` log events.
 */
import type { HistoricalMarketDataPort } from '../../../market-data/MarketData';
import type { Logger } from '../../../observability/Logger';
import {
  DailyPaperPortfolio,
  type PaperRunResult,
  type PaperRunStatus,
} from '../../portfolio/application/DailyPaperPortfolio';
import { ENS_1D_LS, type TrendCandidate } from '../domain/TrendEnsembleDefinition';
import type { TrendEnsembleStrategy } from '../domain/TrendEnsembleStrategy';
import type { TrendMarketDataSource } from './TrendMarketDataSource';
import type { TrendPaperStore } from './TrendPaperStore';

export { DEFAULT_DATA_GRACE_MS } from '../../portfolio/application/DailyPaperPortfolio';

export type TrendRunStatus = PaperRunStatus;
export type TrendRunResult = PaperRunResult;

export interface TrendEnsembleShadowOptions {
  readonly strategy: TrendEnsembleStrategy;
  readonly source: TrendMarketDataSource;
  readonly store: TrendPaperStore;
  readonly clock: Pick<HistoricalMarketDataPort, 'getServerTime'>;
  readonly symbols: readonly string[];
  readonly paperEquityUsdt: number;
  readonly rebalanceDelayMs: number;
  readonly logger: Logger;
  readonly candidate?: TrendCandidate;
  /** Daily summary sender (Telegram); absent = log only. */
  readonly notify?: (text: string) => Promise<void>;
  readonly dataGraceMs?: number;
  readonly now?: () => number;
}

export class TrendEnsembleShadow extends DailyPaperPortfolio {
  constructor(options: TrendEnsembleShadowOptions) {
    const candidate = options.candidate ?? ENS_1D_LS;
    super({
      ...options,
      name: 'trend_ensemble',
      label: 'trend-ensemble',
      summaryIcon: '📈',
      strategyId: 'TREND_ENSEMBLE',
      candidate: {
        id: candidate.id,
        costs: candidate.costs,
        rebalanceBand: candidate.sizing.rebalanceBand,
      },
    });
  }
}
