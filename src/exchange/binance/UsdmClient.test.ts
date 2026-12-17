import { describe, expect, it } from 'vitest';
import { createUsdmClient, USDM_ENDPOINTS, type BinanceUsdmClient } from './UsdmClient';
import * as F from './fixtures/restResponses';
import { withSignedRequestPolicy, SIGNED_FUTURES_METHODS } from '../SignedClient';

type Sent = {
  method: string;
  path: string;
  params: URLSearchParams;
  headers: Record<string, string>;
};

const ROUTES: Record<string, unknown> = {
  'GET /fapi/v1/ping': {},
  'GET /fapi/v1/time': F.SERVER_TIME,
  'GET /fapi/v1/exchangeInfo': F.EXCHANGE_INFO,
  'GET /fapi/v1/depth': F.DEPTH,
  'GET /fapi/v1/klines': F.KLINES,
  'GET /fapi/v1/fundingRate': F.FUNDING_RATE,
  'GET /fapi/v1/premiumIndex': F.PREMIUM_INDEX,
  'POST /fapi/v1/order': F.ORDER,
  'GET /fapi/v1/order': F.QUERY_ORDER,
  'DELETE /fapi/v1/order': F.QUERY_ORDER,
  'DELETE /fapi/v1/allOpenOrders': F.CANCEL_ALL,
  'GET /fapi/v1/openOrders': [F.QUERY_ORDER],
  'GET /fapi/v1/allOrders': [F.QUERY_ORDER],
  'GET /fapi/v2/positionRisk': F.POSITION_RISK_V2,
  'GET /fapi/v1/leverageBracket': F.LEVERAGE_BRACKET,
  'GET /fapi/v2/balance': F.BALANCE_V2,
  'GET /fapi/v2/account': F.ACCOUNT_V2,
  'GET /fapi/v1/userTrades': F.USER_TRADES,
  'GET /fapi/v1/income': F.INCOME,
  'GET /fapi/v1/positionSide/dual': F.POSITION_MODE,
  'POST /fapi/v1/positionSide/dual': F.CODE_OK,
  'POST /fapi/v1/leverage': F.LEVERAGE,
  'POST /fapi/v1/marginType': F.CODE_OK,
  'POST /fapi/v1/listenKey': F.LISTEN_KEY,
  'PUT /fapi/v1/listenKey': F.LISTEN_KEY,
  'DELETE /fapi/v1/listenKey': {},
};

function harness(): { cli: BinanceUsdmClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetcher = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const method = String(init.method);
    const params = new URLSearchParams(
      method === 'POST' ? String(init.body ?? '') : url.search.slice(1),
    );
    sent.push({
      method,
      path: url.pathname,
      params,
      headers: init.headers as Record<string, string>,
    });
    const key = `${method} ${url.pathname}`;
    if (!(key in ROUTES)) return new Response('{"code":-5000,"msg":"no route"}', { status: 404 });
    return new Response(JSON.stringify(ROUTES[key]), { status: 200 });
  };
  const cli = createUsdmClient({
    baseUrl: 'https://fapi.example',
    apiKey: 'key',
    apiSecret: 'secret',
    now: () => 1_700_000_000_000,
    fetch: fetcher as unknown as typeof fetch,
  });
  return { cli, sent };
}

const PUBLIC = new Set([
  'futuresPing',
  'futuresTime',
  'futuresExchangeInfo',
  'futuresBook',
  'futuresCandles',
  'futuresFundingRate',
  'futuresMarkPrice',
]);
const KEYED = new Set(['futuresGetDataStream', 'futuresKeepDataStream', 'futuresCloseDataStream']);

const CALLS: Record<keyof typeof USDM_ENDPOINTS, (cli: BinanceUsdmClient) => Promise<unknown>> = {
  futuresPing: (c) => c.futuresPing(),
  futuresTime: (c) => c.futuresTime(),
  futuresExchangeInfo: (c) => c.futuresExchangeInfo(),
  futuresBook: (c) => c.futuresBook({ symbol: 'BTCUSDT', limit: 20 }),
  futuresCandles: (c) => c.futuresCandles({ symbol: 'BTCUSDT', interval: '1m', limit: 2 }),
  futuresFundingRate: (c) => c.futuresFundingRate({ symbol: 'BTCUSDT', limit: 1 }),
  futuresMarkPrice: (c) => c.futuresMarkPrice(),
  futuresOrder: (c) =>
    c.futuresOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.001' }),
  futuresGetOrder: (c) => c.futuresGetOrder({ symbol: 'BTCUSDT', origClientOrderId: 'abc' }),
  futuresCancelOrder: (c) => c.futuresCancelOrder({ symbol: 'BTCUSDT', orderId: 1_917_641 }),
  futuresCancelAllOpenOrders: (c) => c.futuresCancelAllOpenOrders({ symbol: 'BTCUSDT' }),
  futuresOpenOrders: (c) => c.futuresOpenOrders({ symbol: 'BTCUSDT' }),
  futuresAllOrders: (c) => c.futuresAllOrders({ symbol: 'BTCUSDT', startTime: 1, limit: 100 }),
  futuresPositionRisk: (c) => c.futuresPositionRisk({ symbol: 'BTCUSDT' }),
  futuresLeverageBracket: (c) => c.futuresLeverageBracket({ symbol: 'ETHUSDT' }),
  futuresAccountBalance: (c) => c.futuresAccountBalance(),
  futuresAccountInfo: (c) => c.futuresAccountInfo(),
  futuresUserTrades: (c) => c.futuresUserTrades({ symbol: 'BTCUSDT', startTime: 1, limit: 1000 }),
  futuresPositionMode: (c) => c.futuresPositionMode(),
  futuresPositionModeChange: (c) => c.futuresPositionModeChange({ dualSidePosition: 'false' }),
  futuresLeverage: (c) => c.futuresLeverage({ symbol: 'BTCUSDT', leverage: 21 }),
  futuresMarginType: (c) => c.futuresMarginType({ symbol: 'BTCUSDT', marginType: 'ISOLATED' }),
  futuresIncome: (c) => c.futuresIncome({ symbol: 'BTCUSDT', incomeType: 'COMMISSION' }),
  futuresGetDataStream: (c) => c.futuresGetDataStream(),
  futuresKeepDataStream: (c) => c.futuresKeepDataStream({ listenKey: 'k' }),
  futuresCloseDataStream: (c) => c.futuresCloseDataStream({ listenKey: 'k' }),
};

describe('BinanceUsdmClient endpoints', () => {
  it.each(Object.keys(USDM_ENDPOINTS) as Array<keyof typeof USDM_ENDPOINTS>)(
    '%s hits the documented endpoint with the right security',
    async (name) => {
      const { cli, sent } = harness();
      await CALLS[name](cli);
      expect(sent).toHaveLength(1);
      expect(`${sent[0].method} ${sent[0].path}`).toBe(USDM_ENDPOINTS[name]);
      const signed = sent[0].params.has('signature') && sent[0].params.has('timestamp');
      if (PUBLIC.has(name)) {
        expect(signed).toBe(false);
        expect(sent[0].headers['X-MBX-APIKEY']).toBeUndefined();
      } else if (KEYED.has(name)) {
        expect(signed).toBe(false);
        expect(sent[0].headers['X-MBX-APIKEY']).toBe('key');
      } else {
        expect(signed).toBe(true);
        expect(sent[0].headers['X-MBX-APIKEY']).toBe('key');
        expect(SIGNED_FUTURES_METHODS.has(name)).toBe(true);
      }
    },
  );

  it('every signed client method is covered by the signed-request policy', () => {
    const signed = Object.keys(USDM_ENDPOINTS).filter((n) => !PUBLIC.has(n) && !KEYED.has(n));
    for (const name of signed) expect(SIGNED_FUTURES_METHODS.has(name)).toBe(true);
  });
});

describe('BinanceUsdmClient result shapes (binance-api-node compatible)', () => {
  it('ping → true, time → serverTime', async () => {
    const { cli } = harness();
    expect(await cli.futuresPing()).toBe(true);
    expect(await cli.futuresTime()).toBe(1_499_827_319_559);
  });

  it('depth levels as { price, quantity }', async () => {
    const { cli, sent } = harness();
    expect(await cli.futuresBook({ symbol: 'BTCUSDT', limit: 20 })).toEqual({
      lastUpdateId: 1_027_024,
      bids: [{ price: '4.00000000', quantity: '431.00000000' }],
      asks: [{ price: '4.00000200', quantity: '12.00000000' }],
    });
    expect(sent[0].params.toString()).toBe('symbol=BTCUSDT&limit=20');
  });

  it('klines as objects; baseAssetVolume is the taker buy base volume', async () => {
    const { cli, sent } = harness();
    const [candle] = await cli.futuresCandles({ symbol: 'BTCUSDT', interval: '1m', limit: 2 });
    expect(candle).toEqual({
      openTime: 1_499_040_000_000,
      open: '0.01634790',
      high: '0.80000000',
      low: '0.01575800',
      close: '0.01577100',
      volume: '148976.11427815',
      closeTime: 1_499_644_799_999,
      quoteVolume: '2434.19055334',
      trades: 308,
      baseAssetVolume: '1756.87402397',
      quoteAssetVolume: '28.46694368',
    });
    expect(sent[0].params.get('interval')).toBe('1m');
  });

  it('defaults a LIMIT order to GTC and leaves MARKET orders untouched', async () => {
    const { cli, sent } = harness();
    await cli.futuresOrder({ symbol: 'BTCUSDT', side: 'BUY', quantity: '1', price: '10' });
    await cli.futuresOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '1' });
    expect(sent[0].params.get('type')).toBe('LIMIT');
    expect(sent[0].params.get('timeInForce')).toBe('GTC');
    expect(sent[1].params.has('timeInForce')).toBe(false);
  });

  it('returns the documented JSON for orders, positions, account and history', async () => {
    const { cli } = harness();
    expect(await cli.futuresGetOrder({ symbol: 'BTCUSDT', orderId: 1 })).toMatchObject({
      orderId: 1_917_641,
      status: 'NEW',
      time: 1_579_276_756_075,
    });
    expect((await cli.futuresPositionRisk())[0]).toMatchObject({
      positionAmt: '0.000',
      marginType: 'isolated',
      positionSide: 'BOTH',
    });
    const account = await cli.futuresAccountInfo();
    expect(account.assets[0].availableBalance).toBe('23.72469206');
    expect(account.positions[0]).toMatchObject({ isolated: true, leverage: '100' });
    expect((await cli.futuresAccountBalance())[0].availableBalance).toBe('23.72469206');
    expect((await cli.futuresUserTrades({ symbol: 'BTCUSDT' }))[0].id).toBe(698_759);
    expect((await cli.futuresIncome())[1].tranId).toBe(9_689_322_392);
    expect((await cli.futuresLeverageBracket())[0].brackets[0].initialLeverage).toBe(75);
    expect((await cli.futuresMarkPrice())[0].indexPrice).toBe('11781.80495970');
    expect((await cli.futuresFundingRate({ symbol: 'BTCUSDT' }))[0].fundingRate).toBe(
      '-0.03750000',
    );
    expect((await cli.futuresExchangeInfo()).symbols[0].filters[0]).toMatchObject({
      filterType: 'PRICE_FILTER',
      tickSize: '0.10',
    });
    expect(await cli.futuresPositionMode()).toEqual({ dualSidePosition: true });
    expect((await cli.futuresGetDataStream()).listenKey).toMatch(/^pqia/);
  });

  it('with the signed-request policy every signed call carries recvWindow', async () => {
    const { cli, sent } = harness();
    const wrapped = withSignedRequestPolicy(cli, { recvWindowMs: 6_000, clock: () => undefined });
    await wrapped.futuresAccountInfo();
    await wrapped.futuresTime();
    await wrapped.futuresGetDataStream();
    expect(sent[0].params.get('recvWindow')).toBe('6000');
    expect(sent[1].params.has('recvWindow')).toBe(false);
    expect(sent[2].params.has('recvWindow')).toBe(false);
    // recvWindow precedes timestamp, which precedes the signature.
    expect([...sent[0].params.keys()]).toEqual(['recvWindow', 'timestamp', 'signature']);
  });
});
