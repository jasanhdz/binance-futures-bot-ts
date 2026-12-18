import { afterEach, describe, expect, it, vi } from 'vitest';

const mockClient = vi.hoisted(() => ({
  futuresPing: vi.fn(() => Promise.resolve({})),
  futuresTime: vi.fn(() => Promise.resolve({ serverTime: Date.now() + 10_000 })),
}));
vi.mock('./binance/UsdmClient', () => ({ createUsdmClient: vi.fn(() => mockClient) }));

import { BinanceExchange } from './BinanceAdapter';
import { testBinanceConnection } from '../testing/testConfig';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const binanceError = (code: number) =>
  new Response(
    JSON.stringify({ code, msg: 'Timestamp for this request is outside of the recvWindow.' }),
    {
      status: 400,
    },
  );

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('BinanceExchange signed timestamps', () => {
  it('stamps raw signed requests with the server-clock offset and the configured recvWindow', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ algoId: 5 }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    await exchange.startClock();
    exchange.stopClock();
    expect(exchange.clock.offsetMs).toBeGreaterThan(9_000);
    await exchange.cancelPortfolioStop('BTCUSDT', '5');
    const url = new URL(String((fetch.mock.calls as unknown[][])[0][0]));
    expect(Number(url.searchParams.get('timestamp'))).toBeGreaterThan(Date.now() + 9_000);
    expect(url.searchParams.get('recvWindow')).toBe(String(testBinanceConnection().recvWindowMs));
    // getServerTime is served by the synced clock: no extra REST call.
    const calls = mockClient.futuresTime.mock.calls.length;
    expect(await exchange.getServerTime()).toBeGreaterThan(Date.now() + 9_000);
    expect(mockClient.futuresTime.mock.calls.length).toBe(calls);
  });

  it('re-syncs and retries a signed cancel/read once after -1021', async () => {
    const fetch = vi
      .fn(async () => new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(binanceError(-1021));
    vi.stubGlobal('fetch', fetch);
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    const syncs = mockClient.futuresTime.mock.calls.length;
    await exchange.cancelPortfolioStop('BTCUSDT', '7');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(mockClient.futuresTime.mock.calls.length).toBe(syncs + 1);
  });

  it('re-syncs but never resends a portfolio stop order after -1021', async () => {
    const fetch = vi.fn(async () => binanceError(-1021));
    vi.stubGlobal('fetch', fetch);
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    const syncs = mockClient.futuresTime.mock.calls.length;
    (exchange as any).exchangeInfoCache = {
      ts: Date.now(),
      data: {
        symbols: [
          {
            symbol: 'BTCUSDT',
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: '0.10' },
              { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '1000' },
              { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          },
        ],
      },
    };
    await expect(
      exchange.placePortfolioStopOnce({
        symbol: 'BTCUSDT',
        side: 'SELL',
        quantity: 0.01,
        triggerPrice: 90,
        clientOrderId: 'te-sl-20261217-BTCUSDT',
      }),
    ).rejects.toMatchObject({ code: -1021 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mockClient.futuresTime.mock.calls.length).toBe(syncs + 1);
  });
});
