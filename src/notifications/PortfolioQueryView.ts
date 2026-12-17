/**
 * Read model of the daily paper portfolios for the Telegram queries (/portfolio, /pnl),
 * built from what their stores persist (`state.json` + `days.jsonl`): the same numbers the
 * daily summaries and `ops:shadow:weekly` use. Pure: the caller loads the files.
 */
import type {
  PaperDayRecord,
  PaperPortfolioState,
} from '../strategies/portfolio/application/PaperPortfolioStore';
import type {
  ComboDayRecord,
  ComboState,
} from '../strategies/combo-trend-funding/application/ComboTrendFundingShadow';
import type { PortfolioSummaryKind } from './PortfolioSummaryMessage';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

export interface PortfolioQueryView {
  readonly kind: PortfolioSummaryKind;
  /** `shadow` (paper) for every portfolio today. */
  readonly mode: string;
  /** First day of the paper book (its starting capital is the equity at that close). */
  readonly startDay: string;
  readonly lastDay: string;
  readonly days: number;
  readonly startEquity: number;
  readonly equity: number;
  /** PnL (USDT) and return of the last processed day. */
  readonly dayPnl: number;
  readonly dayReturn: number;
  /** PnL and return over the last 7 days (from the start when younger). */
  readonly weekPnl: number;
  readonly weekReturn: number;
  readonly totalPnl: number;
  readonly totalReturn: number;
  /** Current and worst drawdown from the peak (≤ 0). */
  readonly drawdown: number;
  readonly maxDrawdown: number;
  /** Accumulated trading costs (fees + slippage; combo: + reallocation), USDT. */
  readonly costsUsdt: number;
  /** Accumulated funding (positive = paid, negative = received), USDT. */
  readonly fundingPaidUsdt: number;
  /** Weights of the book: symbols (target weights) or the combo's sleeves. */
  readonly weights: Readonly<Record<string, number>>;
  readonly grossExposure: number;
  readonly netExposure: number;
}

/** Status of one enabled portfolio: its view, or why there is none yet. */
export type PortfolioQueryResult =
  | { readonly kind: PortfolioSummaryKind; readonly view: PortfolioQueryView }
  | { readonly kind: PortfolioSummaryKind; readonly unavailable: string };

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

interface EquityPoint {
  readonly dayOpenMs: number;
  readonly equity: number;
  readonly drawdown: number;
}

function returns(points: readonly EquityPoint[], startEquity: number) {
  const last = points.at(-1);
  const equity = last?.equity ?? startEquity;
  const previous = points.length >= 2 ? points[points.length - 2].equity : startEquity;
  // Equity at the close 7 days before the last one (or the start capital when younger).
  const weekBase = last
    ? ([...points].reverse().find((point) => point.dayOpenMs <= last.dayOpenMs - WEEK_MS)?.equity ??
      startEquity)
    : startEquity;
  return {
    equity,
    dayPnl: equity - previous,
    dayReturn: previous > 0 ? equity / previous - 1 : Number.NaN,
    weekPnl: equity - weekBase,
    weekReturn: weekBase > 0 ? equity / weekBase - 1 : Number.NaN,
    totalPnl: equity - startEquity,
    totalReturn: startEquity > 0 ? equity / startEquity - 1 : Number.NaN,
    maxDrawdown: Math.min(0, ...points.map((point) => point.drawdown).filter(Number.isFinite)),
  };
}

/** trend-ensemble / funding-xs paper book. */
export function paperPortfolioView(
  kind: PortfolioSummaryKind,
  state: PaperPortfolioState,
  days: readonly PaperDayRecord[],
): PortfolioQueryView {
  const last = days.at(-1);
  const weights = last?.targets.weights ?? {};
  const r = returns(days, state.paperEquityUsdt);
  return {
    kind,
    mode: 'shadow',
    startDay: isoDay(state.firstDecisionDayMs),
    lastDay: isoDay(state.lastProcessedDayMs),
    days: days.length,
    startEquity: state.paperEquityUsdt,
    ...r,
    equity: state.lastEquity,
    totalPnl: state.lastEquity - state.paperEquityUsdt,
    totalReturn: state.lastEquity / state.paperEquityUsdt - 1,
    drawdown: state.peakEquity > 0 ? state.lastEquity / state.peakEquity - 1 : Number.NaN,
    costsUsdt: state.totals.fees + state.totals.slippage,
    fundingPaidUsdt: state.totals.funding,
    weights,
    grossExposure: last?.targets.grossExposure ?? 0,
    netExposure: Object.values(weights).reduce(
      (sum, weight) => sum + (Number.isFinite(weight) ? weight : 0),
      0,
    ),
  };
}

/** combo-trend-funding (H6), from its base day. */
export function comboPortfolioView(
  state: ComboState,
  days: readonly ComboDayRecord[],
): PortfolioQueryView {
  const last = days.at(-1);
  const r = returns(days, state.paperEquityUsdt);
  const equity = state.book.equity;
  return {
    kind: 'combo',
    mode: 'shadow',
    startDay: isoDay(state.firstDecisionDayMs),
    lastDay: isoDay(state.lastProcessedDayMs),
    days: days.length,
    startEquity: state.paperEquityUsdt,
    ...r,
    equity,
    totalPnl: equity - state.paperEquityUsdt,
    totalReturn: equity / state.paperEquityUsdt - 1,
    drawdown: state.book.peakEquity > 0 ? equity / state.book.peakEquity - 1 : Number.NaN,
    costsUsdt: state.totals.tradingCosts + state.totals.rebalanceCost,
    fundingPaidUsdt: state.totals.fundingPaid,
    weights: last?.weights ? { trend: last.weights.trend, funding: last.weights.funding } : {},
    grossExposure: last?.grossExposure ?? 0,
    netExposure: last?.netExposure ?? 0,
  };
}
