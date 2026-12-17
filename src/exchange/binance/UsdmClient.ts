/**
 * Typed USDT-M endpoints used by BinanceExchange, on top of BinanceRestClient.
 *
 * Method names and result shapes are those of `binance-api-node` (which this
 * replaces), so the adapter, its tests and the test doubles that inject a `cli`
 * keep working unchanged:
 *  - `futuresPing` → true, `futuresTime` → serverTime (number);
 *  - `futuresBook` levels as `{ price, quantity }`;
 *  - `futuresCandles` rows as objects (`baseAssetVolume` = taker buy base volume);
 *  - `futuresOrder` defaults `type: LIMIT` and `timeInForce: GTC` for LIMIT orders;
 *  - listenKey calls are key-only (no timestamp/signature).
 * Everything else is the Binance JSON as is.
 *
 * `recvWindow` and -1021 recovery are added by `withSignedRequestPolicy`
 * (SignedClient.ts) around this client; timestamps come from the client's `now`.
 */
import { BinanceRestClient, type RequestParams, type RestClientOptions } from './RestClient';
import type {
  AccountInfoResult,
  BalanceResult,
  CancelAllOpenOrdersResult,
  CandleChartResult,
  CodeMsgResult,
  DepthResponse,
  ExchangeInfoResponse,
  FundingRateResult,
  FuturesOrderResult,
  IncomeResult,
  KlineRow,
  LeverageBracketResult,
  LeverageResult,
  ListenKeyResult,
  MarkPriceResult,
  OrderBook,
  PositionModeResult,
  PositionRiskResult,
  ServerTimeResponse,
  UserTradeResult,
} from './types';

type Params = RequestParams;

/** Every endpoint the bot calls through `cli` (see docs/decisions/0007-own-binance-client.md). */
export const USDM_ENDPOINTS = {
  futuresPing: 'GET /fapi/v1/ping',
  futuresTime: 'GET /fapi/v1/time',
  futuresExchangeInfo: 'GET /fapi/v1/exchangeInfo',
  futuresBook: 'GET /fapi/v1/depth',
  futuresCandles: 'GET /fapi/v1/klines',
  futuresFundingRate: 'GET /fapi/v1/fundingRate',
  futuresMarkPrice: 'GET /fapi/v1/premiumIndex',
  futuresOrder: 'POST /fapi/v1/order',
  futuresGetOrder: 'GET /fapi/v1/order',
  futuresCancelOrder: 'DELETE /fapi/v1/order',
  futuresCancelAllOpenOrders: 'DELETE /fapi/v1/allOpenOrders',
  futuresOpenOrders: 'GET /fapi/v1/openOrders',
  futuresAllOrders: 'GET /fapi/v1/allOrders',
  futuresPositionRisk: 'GET /fapi/v2/positionRisk',
  futuresLeverageBracket: 'GET /fapi/v1/leverageBracket',
  futuresAccountBalance: 'GET /fapi/v2/balance',
  futuresAccountInfo: 'GET /fapi/v2/account',
  futuresUserTrades: 'GET /fapi/v1/userTrades',
  futuresPositionMode: 'GET /fapi/v1/positionSide/dual',
  futuresPositionModeChange: 'POST /fapi/v1/positionSide/dual',
  futuresLeverage: 'POST /fapi/v1/leverage',
  futuresMarginType: 'POST /fapi/v1/marginType',
  futuresIncome: 'GET /fapi/v1/income',
  futuresGetDataStream: 'POST /fapi/v1/listenKey',
  futuresKeepDataStream: 'PUT /fapi/v1/listenKey',
  futuresCloseDataStream: 'DELETE /fapi/v1/listenKey',
} as const;

export function toCandle(row: KlineRow): CandleChartResult {
  return {
    openTime: row[0],
    open: row[1],
    high: row[2],
    low: row[3],
    close: row[4],
    volume: row[5],
    closeTime: row[6],
    quoteVolume: row[7],
    trades: row[8],
    baseAssetVolume: row[9],
    quoteAssetVolume: row[10],
  };
}

export function toOrderBook(depth: DepthResponse): OrderBook {
  const level = ([price, quantity]: [string, string]) => ({ price, quantity });
  return {
    lastUpdateId: depth.lastUpdateId,
    bids: depth.bids.map(level),
    asks: depth.asks.map(level),
  };
}

export class BinanceUsdmClient {
  constructor(readonly rest: BinanceRestClient) {}

  // ---------- public market data ----------

  async futuresPing(): Promise<boolean> {
    await this.rest.public('GET', '/fapi/v1/ping');
    return true;
  }

  async futuresTime(): Promise<number> {
    const response = await this.rest.public<ServerTimeResponse>('GET', '/fapi/v1/time');
    return response.serverTime;
  }

  futuresExchangeInfo(): Promise<ExchangeInfoResponse> {
    return this.rest.public('GET', '/fapi/v1/exchangeInfo');
  }

  async futuresBook(params: { symbol: string; limit?: number }): Promise<OrderBook> {
    return toOrderBook(await this.rest.public<DepthResponse>('GET', '/fapi/v1/depth', params));
  }

  async futuresCandles(params: {
    symbol: string;
    interval?: string;
    limit?: number;
    startTime?: number;
    endTime?: number;
  }): Promise<CandleChartResult[]> {
    const rows = await this.rest.public<KlineRow[]>('GET', '/fapi/v1/klines', {
      interval: '5m',
      ...params,
    });
    return rows.map(toCandle);
  }

  futuresFundingRate(params: {
    symbol: string;
    startTime?: number;
    endTime?: number;
    limit?: number;
  }): Promise<FundingRateResult[]> {
    return this.rest.public('GET', '/fapi/v1/fundingRate', params);
  }

  /** All symbols (the bot always asks for the full list and caches it). */
  futuresMarkPrice(): Promise<MarkPriceResult[]> {
    return this.rest.public('GET', '/fapi/v1/premiumIndex');
  }

  // ---------- signed: orders ----------

  futuresOrder(params: Params): Promise<FuturesOrderResult> {
    const payload: Params =
      params.type === undefined || params.type === 'LIMIT'
        ? { type: 'LIMIT', timeInForce: 'GTC', ...params }
        : params;
    return this.rest.signed('POST', '/fapi/v1/order', payload);
  }

  futuresGetOrder(params: Params): Promise<FuturesOrderResult> {
    return this.rest.signed('GET', '/fapi/v1/order', params);
  }

  futuresCancelOrder(params: Params): Promise<FuturesOrderResult> {
    return this.rest.signed('DELETE', '/fapi/v1/order', params);
  }

  futuresCancelAllOpenOrders(params: Params): Promise<CancelAllOpenOrdersResult> {
    return this.rest.signed('DELETE', '/fapi/v1/allOpenOrders', params);
  }

  futuresOpenOrders(params: Params = {}): Promise<FuturesOrderResult[]> {
    return this.rest.signed('GET', '/fapi/v1/openOrders', params);
  }

  futuresAllOrders(params: Params): Promise<FuturesOrderResult[]> {
    return this.rest.signed('GET', '/fapi/v1/allOrders', params);
  }

  // ---------- signed: account ----------

  futuresPositionRisk(params: Params = {}): Promise<PositionRiskResult[]> {
    return this.rest.signed('GET', '/fapi/v2/positionRisk', params);
  }

  futuresLeverageBracket(params: Params = {}): Promise<LeverageBracketResult[]> {
    return this.rest.signed('GET', '/fapi/v1/leverageBracket', params);
  }

  futuresAccountBalance(params: Params = {}): Promise<BalanceResult[]> {
    return this.rest.signed('GET', '/fapi/v2/balance', params);
  }

  futuresAccountInfo(params: Params = {}): Promise<AccountInfoResult> {
    return this.rest.signed('GET', '/fapi/v2/account', params);
  }

  futuresUserTrades(params: Params): Promise<UserTradeResult[]> {
    return this.rest.signed('GET', '/fapi/v1/userTrades', params);
  }

  futuresIncome(params: Params = {}): Promise<IncomeResult[]> {
    return this.rest.signed('GET', '/fapi/v1/income', params);
  }

  futuresPositionMode(params: Params = {}): Promise<PositionModeResult> {
    return this.rest.signed('GET', '/fapi/v1/positionSide/dual', params);
  }

  futuresPositionModeChange(params: Params): Promise<CodeMsgResult> {
    return this.rest.signed('POST', '/fapi/v1/positionSide/dual', params);
  }

  futuresLeverage(params: Params): Promise<LeverageResult> {
    return this.rest.signed('POST', '/fapi/v1/leverage', params);
  }

  futuresMarginType(params: Params): Promise<CodeMsgResult> {
    return this.rest.signed('POST', '/fapi/v1/marginType', params);
  }

  // ---------- user-data stream (API key only) ----------

  futuresGetDataStream(): Promise<ListenKeyResult> {
    return this.rest.keyed('POST', '/fapi/v1/listenKey');
  }

  futuresKeepDataStream(params: { listenKey?: string } = {}): Promise<ListenKeyResult> {
    return this.rest.keyed('PUT', '/fapi/v1/listenKey', params);
  }

  futuresCloseDataStream(params: { listenKey?: string } = {}): Promise<object> {
    return this.rest.keyed('DELETE', '/fapi/v1/listenKey', params);
  }
}

/** Factory used by BinanceExchange (mocked by the adapter tests). */
export function createUsdmClient(options: RestClientOptions): BinanceUsdmClient {
  return new BinanceUsdmClient(new BinanceRestClient(options));
}
