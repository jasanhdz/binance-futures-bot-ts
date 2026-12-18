/**
 * Public market-data ports of the daily portfolio strategies. The streaming market data
 * of micro-burst (order books, aggTrades, live candles) was removed with the strategy
 * (docs/decisions/0009-archive-micro-burst.md).
 */

/** One REST kline of a historical range (`/fapi/v1/klines` with `startTime`). */
export interface HistoricalKline {
  readonly openTime: number;
  readonly closeTime: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

/** One published funding event (`/fapi/v1/fundingRate` with `startTime`). */
export interface FundingRateEvent {
  readonly fundingTime: number;
  /** Fraction (0.0001 = 1 bp); longs pay when positive. */
  readonly fundingRate: number;
}

/**
 * Public historical ranges (no keys): used by daily portfolio strategies to rebuild their
 * bar history and real funding. Pages are capped by `limit` and start at `startTimeMs`
 * (inclusive); callers page forward.
 */
export interface HistoricalMarketDataPort {
  getServerTime(): Promise<number>;
  getKlinesRange(
    symbol: string,
    interval: string,
    startTimeMs: number,
    limit: number,
  ): Promise<HistoricalKline[]>;
  getFundingRateHistory(
    symbol: string,
    startTimeMs: number,
    limit: number,
  ): Promise<FundingRateEvent[]>;
}
