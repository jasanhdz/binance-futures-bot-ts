import type { Logger } from '../observability/Logger';
import type { BinanceDepthSnapshot, MarketDataPort } from './MarketData';
import { AggTradeDataPlane } from './AggTradeDataPlane';
import { CandleDataPlane } from './CandleDataPlane';
import { OrderBookDataPlane } from './OrderBookDataPlane';
import {
  DepthSnapshotCoordinator,
  type DepthSnapshotCoordinatorMetrics,
} from './DepthSnapshotCoordinator';
import { RollingAggTradeBuffer, type AggTradeGap } from './RollingAggTradeBuffer';
import { SynchronizedOrderBook, type SynchronizedOrderBookDeps } from './SynchronizedOrderBook';

export interface SharedMarketDataArchiveObserver {
  onDepth?(symbol: string, depth: any): void;
  onAggTradeGap?(symbol: string, gap: AggTradeGap): void;
  hasAggTradeGap?(symbol: string, fromMs: number, toMs: number): boolean;
}

export interface SharedMarketDataRuntimeDeps {
  exchange: MarketDataPort;
  logger: Logger;
  clock: { now(): number };
  /** `market_data.snapshot_resync_spacing_ms`: min gap between depth snapshots. */
  snapshotResyncSpacingMs?: number;
  /** `market_data.book_max_levels_per_side`: price levels kept per order-book side. */
  bookMaxLevelsPerSide?: number;
}

/**
 * Application-owned canonical market-data state.
 *
 * Strategies acquire leases from these planes; no strategy owns the underlying
 * Binance candle/depth/AggTrade subscriptions. A plane opens one stream per
 * symbol (and interval for candles) and reference-counts all consumers.
 */
export class SharedMarketDataRuntime {
  readonly candleDataPlane: CandleDataPlane;
  readonly orderBookDataPlane: OrderBookDataPlane<SynchronizedOrderBook>;
  readonly aggTradeDataPlane: AggTradeDataPlane<RollingAggTradeBuffer>;
  private archiveObserver: SharedMarketDataArchiveObserver = {};
  private readonly depthSnapshots: DepthSnapshotCoordinator<BinanceDepthSnapshot>;

  constructor(private readonly deps: SharedMarketDataRuntimeDeps) {
    const { exchange, logger, clock } = deps;

    this.depthSnapshots = new DepthSnapshotCoordinator(
      (symbol, levels) => exchange.getDepthSnapshot!(symbol, levels),
      logger,
      { minSpacingMs: deps.snapshotResyncSpacingMs },
    );

    this.candleDataPlane = new CandleDataPlane({
      clock,
      subscribe: (symbol, interval, onCandle) => {
        if (!exchange.subscribeToKlineCandles) {
          logger.warn('shared_market_data_exchange_no_kline_stream', { symbol, interval });
          return () => {};
        }
        return exchange.subscribeToKlineCandles(symbol, interval, (update) => {
          onCandle(update.candle, update.observedAtMs);
        });
      },
      fetch: (symbol, interval, limit) => exchange.getCandles(symbol, interval, limit),
    });

    this.orderBookDataPlane = new OrderBookDataPlane((symbol) => {
      const bookDeps: SynchronizedOrderBookDeps = {
        snapshotSource: {
          getSnapshot: async (sym: string, levels: number) => {
            if (!exchange.getDepthSnapshot) {
              throw new Error('Exchange does not support depth snapshot');
            }
            return this.depthSnapshots.request(sym, levels);
          },
        },
        diffSource: {
          onDiff: (sym: string, callback: (event: any) => void) => {
            if (!exchange.subscribeToDepthDiff) {
              logger.warn('shared_market_data_exchange_no_depth_diff', { symbol: sym });
              return () => {};
            }
            return exchange.subscribeToDepthDiff(sym, '100ms', (depth) => {
              this.archiveObserver.onDepth?.(sym, depth);
              callback(depth);
            });
          },
        },
        logger,
        clock,
        getServerTime: () => exchange.getServerTime(),
        maxLevelsPerSide: deps.bookMaxLevelsPerSide,
      };
      return new SynchronizedOrderBook(symbol, bookDeps);
    });

    this.aggTradeDataPlane = new AggTradeDataPlane(
      (symbol) =>
        new RollingAggTradeBuffer(
          clock,
          undefined,
          undefined,
          (gap) => this.archiveObserver.onAggTradeGap?.(symbol, gap),
          (fromMs, toMs) => this.archiveObserver.hasAggTradeGap?.(symbol, fromMs, toMs) ?? false,
        ),
      {
        subscribe: (symbol, onEvent, onStatus) => {
          if (!exchange.subscribeToAggTrades) return () => {};
          return exchange.subscribeToAggTrades(
            symbol,
            (trade) =>
              onEvent({
                eventTime: trade.eventTime,
                receivedAtMs: trade.receivedAtMs,
                price: Number(trade.price),
                quantity: Number(trade.quantity),
                isBuyerMaker: trade.isBuyerMaker,
                tradeTime: trade.tradeTime,
                aggregateTradeId: trade.aggregateTradeId,
                firstTradeId: trade.firstTradeId,
                lastTradeId: trade.lastTradeId,
                localCausality: trade.localCausality,
              }),
            onStatus,
          );
        },
      },
    );
  }

  setArchiveObserver(observer?: SharedMarketDataArchiveObserver): void {
    this.archiveObserver = observer ?? {};
  }

  getDepthSnapshotMetrics(): DepthSnapshotCoordinatorMetrics {
    return this.depthSnapshots.getMetrics();
  }

  close(): void {
    this.depthSnapshots.close();
    this.candleDataPlane.close();
    this.orderBookDataPlane.close();
    this.aggTradeDataPlane.close();
    this.archiveObserver = {};
  }
}
