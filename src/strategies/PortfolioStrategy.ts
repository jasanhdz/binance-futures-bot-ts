/**
 * Contract of a portfolio strategy: unlike micro-burst (per-trade intents with stops), it
 * decides *target weights per symbol* (notional / equity, signed) once per bar of its
 * interval, from the closed bars of its whole universe. A runtime scheduler fetches the
 * history at each bar close and hands the targets to an executor (paper in shadow).
 *
 * Implementations are pure: no I/O, no clock; everything comes through `history`.
 */

export type PortfolioStrategyId = 'TREND_ENSEMBLE' | 'FUNDING_XS';

/** Strategy-level switch after applying the `bot.mode` ceiling. `live` is not supported yet. */
export type PortfolioStrategyMode = 'off' | 'shadow';

/** Column arrays of one symbol on the history grid (NaN before listing, forward-filled gaps). */
export interface PortfolioBarSeries {
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
  /** First grid index with a real bar, or the grid length when the symbol never traded. */
  readonly firstIndex: number;
}

/** Published funding events of one symbol, oldest first (timestamps rounded to the minute). */
export interface FundingSeries {
  readonly length: number;
  readonly timeMs: ArrayLike<number>;
  /** Funding rate as a fraction; longs pay when positive. */
  readonly rate: ArrayLike<number>;
}

/** Closed bars of the universe on one regular UTC grid. */
export interface PortfolioHistory {
  readonly intervalMs: number;
  /** Bar open times (ms), strictly increasing, spaced by `intervalMs`. */
  readonly openTimeMs: Float64Array;
  readonly symbols: readonly string[];
  readonly series: Readonly<Record<string, PortfolioBarSeries>>;
  /**
   * Funding events per symbol, for strategies that read funding (funding-xs). A strategy
   * must only use the events with timestamp <= the decision close.
   */
  readonly funding?: Readonly<Record<string, FundingSeries>>;
}

export interface PortfolioTargets {
  /** Grid index of the bar whose close the decision was taken at. */
  readonly index: number;
  /** Close time of that bar (ms): the decision time. */
  readonly asOfCloseMs: number;
  /** Raw strategy output per symbol (0 when not listed yet). */
  readonly signals: Readonly<Record<string, number>>;
  /** Target weight per symbol (notional / equity), executed at the next bar's open. */
  readonly weights: Readonly<Record<string, number>>;
  /** Σ|weight|. */
  readonly grossExposure: number;
}

export interface PortfolioStrategy {
  readonly id: PortfolioStrategyId;
  /** Identifier of the exact definition (e.g. the frozen candidate fingerprint). */
  readonly definitionHash: string;
  readonly intervalMs: number;
  /**
   * Targets decided at the close of the bar closing at `asOfCloseMs`, using only bars up
   * to and including it.
   */
  computeTargets(asOfCloseMs: number, history: PortfolioHistory): PortfolioTargets;
  /** Same as `computeTargets` for every bar closing in [fromCloseMs, toCloseMs], in order. */
  computeTargetSeries(
    fromCloseMs: number,
    toCloseMs: number,
    history: PortfolioHistory,
  ): PortfolioTargets[];
}
