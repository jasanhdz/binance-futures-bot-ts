import { beforeEach, describe, expect, it, vi } from 'vitest';

const exchangeInfo = {
  symbols: [
    {
      symbol: 'BTCUSDT',
      filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.10' },
        { filterType: 'LOT_SIZE', stepSize: '0.001' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' },
        { filterType: 'MIN_NOTIONAL', notional: '100' },
      ],
    },
    {
      symbol: 'ETHUSDT',
      filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.01' },
        { filterType: 'LOT_SIZE', stepSize: '0.001' },
        { filterType: 'MIN_NOTIONAL', notional: '20' },
      ],
    },
  ],
};
const brackets = (symbol: string) => ({
  symbol,
  brackets: [
    { notionalFloor: 0, notionalCap: 50_000, initialLeverage: 50, maintMarginRatio: 0.004, cum: 0 },
  ],
});

const mockClient = vi.hoisted(() => ({
  futuresPing: vi.fn(async () => ({})),
  futuresTime: vi.fn(async () => ({ serverTime: Date.now() })),
  futuresExchangeInfo: vi.fn(async () => ({}) as any),
  futuresLeverageBracket: vi.fn(async (_p?: any) => [] as any[]),
  futuresPositionMode: vi.fn(async () => ({ dualSidePosition: true })),
  futuresPositionModeChange: vi.fn(async (_p?: any) => ({ code: 200 })),
  futuresPositionRisk: vi.fn(async (_p?: any) => [] as any[]),
  futuresMarginType: vi.fn(async (_p?: any) => ({ code: 200 })),
  futuresLeverage: vi.fn(async (p: any) => ({ symbol: p.symbol, leverage: p.leverage })),
  futuresOrder: vi.fn(async (_p?: any) => ({})),
}));
vi.mock('./binance/UsdmClient', () => ({ createUsdmClient: vi.fn(() => mockClient) }));

import { BinanceExchange } from './BinanceAdapter';
import { testBinanceConnection } from '../testing/testConfig';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const symbol = new URL(url).searchParams.get('symbol');
      return new Response(JSON.stringify({ symbol, takerCommissionRate: '0.0005' }), {
        status: 200,
      });
    }),
  );
  mockClient.futuresExchangeInfo.mockResolvedValue(exchangeInfo);
  mockClient.futuresLeverageBracket.mockImplementation(async (p?: any) =>
    p?.symbol
      ? [brackets(p.symbol)]
      : [brackets('BTCUSDT'), brackets('ETHUSDT'), brackets('XRPUSDT')],
  );
  mockClient.futuresPositionRisk.mockResolvedValue([
    { symbol: 'BTCUSDT', leverage: '5', marginType: 'isolated', positionAmt: '0' },
    { symbol: 'ETHUSDT', leverage: '3', marginType: 'cross', positionAmt: '0' },
  ]);
});

function exchange(ttlMs = 6 * 3_600_000) {
  return new BinanceExchange(logger, testBinanceConnection(), {
    metadataCacheTtlMs: ttlMs,
    prewarm: true,
  });
}

describe('BinanceExchange session pre-warm', () => {
  it('sets one-way mode and ISOLATED margin, and caches leverage, filters, brackets and fees', async () => {
    const ex = exchange();
    await ex.prewarm(['BTCUSDT', 'ETHUSDT']);
    expect(mockClient.futuresPositionModeChange).toHaveBeenCalledWith(
      expect.objectContaining({ dualSidePosition: 'false' }),
    );
    expect(mockClient.futuresMarginType).toHaveBeenCalledTimes(1);
    expect(mockClient.futuresMarginType).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'ETHUSDT', marginType: 'ISOLATED' }),
    );
    const calls = () =>
      mockClient.futuresExchangeInfo.mock.calls.length +
      mockClient.futuresLeverageBracket.mock.calls.length +
      mockClient.futuresPositionMode.mock.calls.length +
      (fetch as any).mock.calls.length;
    const before = calls();
    // Hot path after pre-warm: filters, leverage and margin need no REST call.
    await ex.getSymbolFilters('BTCUSDT', 5);
    await ex.setLeverage('BTCUSDT', 5);
    await ex.ensureMarginType('BTCUSDT', 'ISOLATED');
    await ex.ensureMarginType('ETHUSDT', 'ISOLATED');
    expect(calls()).toBe(before);
    expect(mockClient.futuresLeverage).not.toHaveBeenCalled();
    expect(mockClient.futuresMarginType).toHaveBeenCalledTimes(1);
  });

  it('changes leverage only when the cached value differs', async () => {
    const ex = exchange();
    await ex.prewarm(['BTCUSDT']);
    await ex.setLeverage('BTCUSDT', 5);
    expect(mockClient.futuresLeverage).not.toHaveBeenCalled();
    await ex.setLeverage('BTCUSDT', 4);
    await ex.setLeverage('BTCUSDT', 4);
    expect(mockClient.futuresLeverage).toHaveBeenCalledTimes(1);
    expect(mockClient.futuresLeverage).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'BTCUSDT', leverage: 4 }),
    );
    // A -2027 rejection (max position at this leverage) drops the leverage cache.
    mockClient.futuresOrder.mockRejectedValueOnce(
      Object.assign(new Error('Exceeded the maximum allowable position at current leverage.'), {
        code: -2027,
      }),
    );
    await expect(ex.marketOpen('BTCUSDT', 'LONG', 0.01, 'se_lev_test')).rejects.toMatchObject({
      code: -2027,
    });
    await ex.setLeverage('BTCUSDT', 4);
    expect(mockClient.futuresLeverage).toHaveBeenCalledTimes(2);
  });

  it('expires metadata after the TTL and invalidates filters on a precision rejection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ex = exchange(60_000);
      await ex.getSymbolFilters('BTCUSDT', 5);
      await ex.getSymbolFilters('BTCUSDT', 5);
      expect(mockClient.futuresExchangeInfo).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 60_001);
      await ex.getSymbolFilters('BTCUSDT', 5);
      expect(mockClient.futuresExchangeInfo).toHaveBeenCalledTimes(2);
      (ex as any).hedgeCache = { value: false, at: Date.now() };
      mockClient.futuresOrder.mockRejectedValueOnce(
        Object.assign(new Error('Precision is over the maximum defined for this asset.'), {
          code: -1111,
        }),
      );
      await expect(ex.marketOpen('BTCUSDT', 'LONG', 0.01, 'se_prec_test')).rejects.toMatchObject({
        code: -1111,
      });
      await ex.getSymbolFilters('BTCUSDT', 5);
      expect(mockClient.futuresExchangeInfo).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches the commission rate used by the entry risk evidence', async () => {
    const ex = exchange();
    await ex.prewarm(['BTCUSDT']);
    const fees = (fetch as any).mock.calls.length;
    expect(await (ex as any).cachedCommissionRate('BTCUSDT')).toBe(0.0005);
    expect((fetch as any).mock.calls.length).toBe(fees);
  });
});
