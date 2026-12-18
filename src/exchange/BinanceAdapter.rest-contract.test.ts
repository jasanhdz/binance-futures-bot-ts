/**
 * BinanceExchange over the real in-house client (no client mock): only `fetch` is
 * stubbed, answering with Binance-format fixtures. Pins what the adapter reads from
 * each endpoint and how Binance errors surface, so the client swap keeps behaviour.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BinanceExchange } from './BinanceAdapter';
import { testBinanceConnection } from '../testing/testConfig';
import * as F from './binance/fixtures/restResponses';
import { getRateLimitMetrics, resetRateLimitStateForTests } from './rate-limit';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

type Route = { status?: number; body: unknown; headers?: Record<string, string> };
type Sent = { method: string; path: string; params: URLSearchParams; apiKey?: string };

function stubBinance(routes: Record<string, Route | unknown>) {
  const sent: Sent[] = [];
  const fetcher = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const method = String(init.method ?? 'GET');
    const headers = (init.headers ?? {}) as Record<string, string>;
    sent.push({
      method,
      path: url.pathname,
      params: new URLSearchParams(method === 'POST' ? String(init.body ?? '') : url.search),
      apiKey: headers['X-MBX-APIKEY'],
    });
    const key = `${method} ${url.pathname}`;
    const route = (key in routes ? routes[key] : key === 'GET /fapi/v1/ping' ? {} : undefined) as
      | Route
      | unknown;
    if (route === undefined)
      return new Response('{"code":-5000,"msg":"no route"}', { status: 404 });
    const explicit =
      route && typeof route === 'object' && 'body' in (route as object) ? (route as Route) : null;
    const body = explicit ? explicit.body : route;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status: explicit?.status ?? 200,
      headers: explicit?.headers,
    });
  });
  vi.stubGlobal('fetch', fetcher);
  return { sent, fetcher };
}

beforeEach(() => resetRateLimitStateForTests());
afterEach(() => {
  vi.unstubAllGlobals();
  resetRateLimitStateForTests();
});

describe('BinanceExchange over the in-house REST client', () => {
  it('reads mark price, klines and funding history from documented payloads', async () => {
    const { sent } = stubBinance({
      'GET /fapi/v1/premiumIndex': F.PREMIUM_INDEX,
      'GET /fapi/v1/fundingRate': F.FUNDING_RATE,
      'GET /fapi/v1/klines': F.KLINES,
    });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    expect(await exchange.getMarkPrice('BTCUSDT')).toBe(11793.63104562);
    const [kline] = await exchange.getKlinesRange('BTCUSDT', '1h', 1_499_040_000_000, 1);
    expect(kline).toMatchObject({
      openTime: 1_499_040_000_000,
      open: 0.0163479,
      close: 0.015771,
      volume: 148976.11427815,
      closeTime: 1_499_644_799_999,
    });
    expect(await exchange.getFundingRateHistory('BTCUSDT', 0, 1)).not.toHaveLength(0);
    const klines = sent.find((s) => s.path === '/fapi/v1/klines')!;
    expect(klines.params.get('startTime')).toBe('1499040000000');
    expect(klines.apiKey).toBeUndefined();
  });

  it('signs account reads with recvWindow, timestamp and the API key', async () => {
    const { sent } = stubBinance({ 'GET /fapi/v2/balance': F.BALANCE_V2 });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    expect(await exchange.getUSDTBalance()).toBe(23.72469206);
    const balance = sent.find((s) => s.path === '/fapi/v2/balance')!;
    expect(balance.apiKey).toBe('synthetic-key');
    expect(balance.params.get('recvWindow')).toBe('20000');
    expect(Number(balance.params.get('timestamp'))).toBeGreaterThan(0);
    expect(balance.params.get('signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('surfaces a Binance rejection with its code (algo cancel -2011)', async () => {
    stubBinance({
      'DELETE /fapi/v1/algoOrder': {
        status: 400,
        body: '{"code":-2011,"msg":"Unknown order sent."}',
      },
    });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    await expect(exchange.cancelPortfolioStop('BTCUSDT', '42')).rejects.toMatchObject({
      code: -2011,
      status: 400,
    });
  });

  it('records a 429 on a client endpoint in the shared rate-limit state', async () => {
    stubBinance({
      'GET /fapi/v1/premiumIndex': {
        status: 429,
        body: F.ERRORS.tooManyRequests.body,
        headers: { 'Retry-After': '0' },
      },
    });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    const before = getRateLimitMetrics().rateLimitEvents;
    await expect(exchange.getMarkPrice('BTCUSDT')).rejects.toMatchObject({
      status: 429,
      code: -1003,
    });
    expect(getRateLimitMetrics().rateLimitEvents).toBeGreaterThan(before);
    expect(getRateLimitMetrics().lastStatus).toBe(429);
  });

  it('serves getServerTime from /fapi/v1/time without signing before the first sync', async () => {
    const { sent } = stubBinance({ 'GET /fapi/v1/time': F.SERVER_TIME });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    expect(await exchange.getServerTime()).toBe(1_499_827_319_559);
    const time = sent.find((s) => s.path === '/fapi/v1/time')!;
    expect(time.params.has('signature')).toBe(false);
  });

  describe('portfolio order RESULT without avgPrice (testnet 2026-12, F6)', () => {
    const CLIENT_ID = 'te-20261217-BTCUSDT-o001';
    const buy = {
      symbol: 'BTCUSDT',
      side: 'BUY' as const,
      quantity: 0.915,
      reduceOnly: false,
      type: 'MARKET' as const,
      clientOrderId: CLIENT_ID,
    };
    /**
     * Keys the testnet RESULT carried (15:23:27; same set on the 2026-12-17 re-run, which
     * also showed priceMatch/selfTradePreventionMode/goodTillDate): no avgPrice, no cumQuote.
     */
    const TESTNET_RESULT = {
      orderId: 4_051_210_993,
      symbol: 'BTCUSDT',
      status: 'FILLED',
      clientOrderId: CLIENT_ID,
      price: '0.00',
      origQty: '0.915',
      executedQty: '0.915',
      cumQty: '0.915',
      timeInForce: 'GTC',
      type: 'MARKET',
      reduceOnly: false,
      closePosition: false,
      side: 'BUY',
      positionSide: 'BOTH',
      stopPrice: '0.00',
      workingType: 'CONTRACT_PRICE',
      priceProtect: false,
      origType: 'MARKET',
      priceMatch: 'NONE',
      selfTradePreventionMode: 'EXPIRE_MAKER',
      goodTillDate: 0,
      updateTime: 1_797_520_000_000,
    };
    const routes = (extra: Record<string, unknown>) => ({
      'GET /fapi/v1/positionSide/dual': { dualSidePosition: false },
      'GET /fapi/v1/exchangeInfo': F.EXCHANGE_INFO,
      'POST /fapi/v1/order': TESTNET_RESULT,
      ...extra,
    });

    it('takes the fill price from the exact order query and keeps status/executedQty', async () => {
      const { sent } = stubBinance(
        routes({
          'GET /fapi/v1/order': { ...TESTNET_RESULT, avgPrice: '1467.04926776', time: 1 },
        }),
      );
      const exchange = new BinanceExchange(logger, testBinanceConnection());
      await expect(exchange.submitPortfolioOrderOnce(buy)).resolves.toMatchObject({
        avgPrice: 1467.04926776,
        orderId: '4051210993',
        executedQty: 0.915,
        status: 'FILLED',
      });
      const query = sent.find((s) => s.method === 'GET' && s.path === '/fapi/v1/order')!;
      expect(query.params.get('orderId')).toBe('4051210993');
    });

    it('uses cumQuote / executedQty when the response carries cumQuote', async () => {
      const { sent } = stubBinance(
        routes({ 'POST /fapi/v1/order': { ...TESTNET_RESULT, cumQuote: '1342.35' } }),
      );
      const exchange = new BinanceExchange(logger, testBinanceConnection());
      const receipt = await exchange.submitPortfolioOrderOnce(buy);
      expect(receipt.avgPrice).toBeCloseTo(1342.35 / 0.915, 9);
      expect(sent.some((s) => s.method === 'GET' && s.path === '/fapi/v1/order')).toBe(false);
    });

    it('falls back to the order trades, then to 0 (lookup by clientOrderId)', async () => {
      stubBinance(
        routes({
          'GET /fapi/v1/order': { ...TESTNET_RESULT, avgPrice: '0' },
          'GET /fapi/v1/userTrades': [
            {
              ...F.USER_TRADES[0],
              symbol: 'BTCUSDT',
              orderId: 4_051_210_993,
              price: '1467',
              qty: '0.5',
            },
            {
              ...F.USER_TRADES[0],
              symbol: 'BTCUSDT',
              orderId: 4_051_210_993,
              price: '1468',
              qty: '0.415',
            },
          ],
        }),
      );
      const exchange = new BinanceExchange(logger, testBinanceConnection());
      const receipt = await exchange.submitPortfolioOrderOnce(buy);
      expect(receipt.avgPrice).toBeCloseTo((1467 * 0.5 + 1468 * 0.415) / 0.915, 9);

      stubBinance(routes({ 'GET /fapi/v1/order': { ...TESTNET_RESULT, avgPrice: '0' } }));
      const unknown = await new BinanceExchange(
        logger,
        testBinanceConnection(),
      ).submitPortfolioOrderOnce(buy);
      expect(unknown).toMatchObject({ avgPrice: 0, executedQty: 0.915, status: 'FILLED' });
    });

    it('sends the signed order as a form body with the signature last (accepted by Binance)', async () => {
      const { fetcher } = stubBinance(
        routes({ 'POST /fapi/v1/order': { ...TESTNET_RESULT, avgPrice: '1467.1' } }),
      );
      const exchange = new BinanceExchange(logger, testBinanceConnection());
      await exchange.submitPortfolioOrderOnce(buy);
      const [url, init] = fetcher.mock.calls.find(
        ([, i]) => (i as RequestInit).method === 'POST',
      ) as [string, RequestInit & { headers: Record<string, string> }];
      expect(new URL(url).search).toBe('');
      expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
      expect(init.headers['X-MBX-APIKEY']).toBe('synthetic-key');
      const body = String(init.body);
      expect(body).toMatch(
        /^symbol=BTCUSDT&side=BUY&type=MARKET&quantity=0\.915&newClientOrderId=te-20261217-BTCUSDT-o001&newOrderRespType=RESULT&recvWindow=20000&timestamp=\d+&signature=[0-9a-f]{64}$/,
      );
    });
  });
});
