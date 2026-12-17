/**
 * Durable state of the trend-ensemble paper portfolio, in `<data_dir>/trend-ensemble/`. The
 * store, its file format and its crash semantics are shared by every daily paper portfolio
 * (`src/strategies/portfolio/application/PaperPortfolioStore.ts`); this module keeps the
 * trend names.
 */
import {
  type PaperDayRecord,
  type PaperPortfolioState,
  PaperPortfolioStore,
  type PaperTotals,
} from '../../portfolio/application/PaperPortfolioStore';

export {
  type ExecutionPriceSource,
  PAPER_STATE_VERSION as TREND_STATE_VERSION,
  readPaperDays as readTrendDays,
} from '../../portfolio/application/PaperPortfolioStore';

export type TrendPaperTotals = PaperTotals;
export type TrendDayRecord = PaperDayRecord;
export type TrendPaperState = PaperPortfolioState & { strategy: 'TREND_ENSEMBLE' };

export class TrendPaperStore extends PaperPortfolioStore<TrendPaperState> {}
