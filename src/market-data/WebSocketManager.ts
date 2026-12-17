import { type Logger } from '../observability/Logger';
import { type BinanceDepthDiffEvent } from './MarketData';
import { parseAggTrade, parseDepth } from './NormalizedMarketEvents';
import { MarketDataHub, type RawWebSocket } from './MarketDataHub';
import { CombinedMarketDataHub, type ReconnectPolicy } from './CombinedMarketDataHub';
import { MARKET, PUBLIC } from './MarketDataEndpoints';
import { createWsWebSocket } from './WsWebSocketFactory';
import type { LocalCausalEventStamp } from './LocalCausalWatermark';

export interface WebSocketConfig {
  reconnectIntervalMs?: number;
  watchdogTimeoutMs?: number;
  maxRetries?: number;
  isTestnet?: boolean;
  marketDataHub?: MarketDataHub | CombinedMarketDataHub;
  combinedStreams?: boolean;
  /** Reconnect backoff / proactive rotation (YAML `market_data:`). */
  reconnect?: Partial<ReconnectPolicy>;
  /** Socket factory for the combined hub (default `createWsWebSocket`). */
  webSocketFactory?: (url: string) => RawWebSocket;
}

/** Kline update from the `<symbol>@kline_<interval>` stream (Binance field names mapped). */
export interface WsKlineCandle {
  startTime: number;
  closeTime: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  /** Taker buy base asset volume (`k.V`). */
  baseAssetVolume: string;
  /** Same as `baseAssetVolume` (kept for older readers). */
  buyVolume: string;
}

export class WebSocketManager {
  private readonly marketDataHub: MarketDataHub | CombinedMarketDataHub;

  constructor(
    private readonly logger: Logger,
    config: WebSocketConfig = {},
  ) {
    this.marketDataHub =
      config.marketDataHub ??
      ((config.combinedStreams ?? true)
        ? new CombinedMarketDataHub(logger, {
            isTestnet: config.isTestnet,
            watchdogTimeoutMs: config.watchdogTimeoutMs,
            reconnect: config.reconnect,
            webSocketFactory: config.webSocketFactory ?? createWsWebSocket,
          })
        : new MarketDataHub(logger, {
            isTestnet: config.isTestnet,
            watchdogTimeoutMs: config.watchdogTimeoutMs,
          }));
  }

  public connectCandles(
    symbol: string,
    interval: string,
    callback: (candle: WsKlineCandle) => void,
  ): () => void {
    return this.marketDataHub.subscribe(
      `${symbol.toLowerCase()}@kline_${interval}`,
      MARKET,
      (event) => {
        const candle = event.k;
        if (!candle) return;
        callback({
          startTime: candle.t,
          closeTime: candle.T,
          open: candle.o,
          high: candle.h,
          low: candle.l,
          close: candle.c,
          volume: candle.v,
          baseAssetVolume: candle.V,
          buyVolume: candle.V,
        });
      },
    );
  }

  public connectAggTrades(
    symbol: string,
    callback: (trade: {
      isBuyerMaker: boolean;
      quantity: string;
      price: string;
      eventTime: number;
      receivedAtMs: number;
      tradeTime?: number;
      aggregateTradeId?: number;
      firstTradeId?: number;
      lastTradeId?: number;
      localCausality?: LocalCausalEventStamp;
    }) => void,
    onStatus?: (status: 'connecting' | 'open' | 'reconnecting') => void,
  ): () => void {
    return this.marketDataHub.subscribe(
      `${symbol.toLowerCase()}@aggTrade`,
      MARKET,
      (event) => {
        const parsed = parseAggTrade(symbol, event, event.receivedAtMs);
        if (!parsed) return;
        callback({
          isBuyerMaker: parsed.isBuyerMaker,
          quantity: String(parsed.quantity),
          price: String(parsed.price),
          eventTime: parsed.eventTimeMs,
          receivedAtMs: parsed.receivedAtMs,
          tradeTime: parsed.tradeTimeMs,
          aggregateTradeId: parsed.aggregateTradeId,
          firstTradeId: parsed.firstTradeId,
          lastTradeId: parsed.lastTradeId,
          localCausality: parsed.localCausality,
        });
      },
      onStatus,
    );
  }

  public connectPartialDepth(
    symbol: string,
    levels: number,
    speed: '100ms' | '250ms' | '500ms',
    callback: (depth: any) => void,
  ): () => void {
    if (![5, 10, 20].includes(levels)) {
      throw new Error(`Unsupported Binance partial-depth level: ${levels}`);
    }
    return this.marketDataHub.subscribe(
      `${symbol.toLowerCase()}@depth${levels}@${speed}`,
      PUBLIC,
      (event) => {
        callback({
          ...event,
          bids: event.b ?? event.bids ?? [],
          asks: event.a ?? event.asks ?? [],
        });
      },
    );
  }

  public connectDepthDiff(
    symbol: string,
    speed: '100ms' | '250ms' | '500ms',
    callback: (depth: BinanceDepthDiffEvent) => void,
  ): () => void {
    return this.marketDataHub.subscribe(
      `${symbol.toLowerCase()}@depth@${speed}`,
      PUBLIC,
      (event) => {
        const parsed = parseDepth(symbol, event, event.receivedAtMs);
        if (!parsed) return;
        callback({
          U: parsed.firstUpdateId,
          u: parsed.finalUpdateId,
          pu: parsed.previousFinalUpdateId ?? 0,
          bids: parsed.bids.map((level) => [level[0], level[1]] as [string, string]),
          asks: parsed.asks.map((level) => [level[0], level[1]] as [string, string]),
          E: parsed.eventTimeMs,
          T: parsed.transactionTimeMs ?? parsed.eventTimeMs,
          receivedAtMs: parsed.receivedAtMs,
          localCausality: parsed.localCausality,
        });
      },
    );
  }

  public disconnectAll(): void {
    this.marketDataHub.close();
  }

  public getMarketDataHealth() {
    return this.marketDataHub.getHealth();
  }

  public simulateChaos(durationMs: number): void {
    this.logger.warn('market_data_ws_chaos', { durationMs });
    this.marketDataHub.reconnectAll();
  }
}
