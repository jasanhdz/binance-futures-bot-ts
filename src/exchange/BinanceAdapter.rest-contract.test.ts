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
  it('reads depth, mark/index, funding and candles from documented payloads', async () => {
    const { sent } = stubBinance({
      'GET /fapi/v1/depth': F.DEPTH,
      'GET /fapi/v1/premiumIndex': F.PREMIUM_INDEX,
      'GET /fapi/v1/fundingRate': F.FUNDING_RATE,
      'GET /fapi/v1/klines': F.KLINES,
    });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    expect(await exchange.getDepthSnapshot('BTCUSDT', 20)).toMatchObject({
      lastUpdateId: 1_027_024,
      bids: [['4.00000000', '431.00000000']],
      asks: [['4.00000200', '12.00000000']],
    });
    expect(await exchange.getMarkPrice('BTCUSDT')).toBe(11793.63104562);
    expect(await exchange.getBasisSnapshot('BTCUSDT')).toMatchObject({
      markPrice: 11793.63104562,
      indexPrice: 11781.8049597,
    });
    expect(await exchange.getFundingRate('BTCUSDT')).toEqual({
      rate: -0.0375,
      nextFundingTime: 1_570_608_000_000,
    });
    const [candle] = await exchange.getCandles('BTCUSDT', '1m', 1);
    expect(candle).toMatchObject({
      openTime: 1_499_040_000_000,
      open: 0.0163479,
      close: 0.015771,
      volume: 148976.11427815,
      buyVolume: 1756.87402397,
      closeTime: 1_499_644_799_999,
    });
    const depth = sent.find((s) => s.path === '/fapi/v1/depth')!;
    expect(depth.params.toString()).toBe('symbol=BTCUSDT&limit=20');
    expect(depth.apiKey).toBeUndefined();
    expect(sent.find((s) => s.path === '/fapi/v1/klines')!.params.get('limit')).toBe('240');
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

  it('surfaces a Binance rejection with its code (cancel-all -2011)', async () => {
    stubBinance({
      'DELETE /fapi/v1/allOpenOrders': {
        status: 400,
        body: '{"code":-2011,"msg":"Unknown order sent."}',
      },
    });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    await expect(exchange.cancelAllOrders('BTCUSDT')).rejects.toMatchObject({
      code: -2011,
      status: 400,
      response: { data: { code: -2011 } },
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
    await expect(exchange.getBasisSnapshot('BTCUSDT')).rejects.toMatchObject({
      status: 429,
      code: -1003,
    });
    expect(getRateLimitMetrics().rateLimitEvents).toBeGreaterThan(before);
    expect(getRateLimitMetrics().lastStatus).toBe(429);
  });

  it('serves getServerTimeWithSignal from /fapi/v1/time without signing', async () => {
    const { sent } = stubBinance({ 'GET /fapi/v1/time': F.SERVER_TIME });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    expect(await exchange.getServerTimeWithSignal(new AbortController().signal)).toBe(
      1_499_827_319_559,
    );
    const time = sent.find((s) => s.path === '/fapi/v1/time')!;
    expect(time.params.has('signature')).toBe(false);
  });
});
