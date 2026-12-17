import { describe, expect, it, vi } from 'vitest';

const mockClient = vi.hoisted(() => ({
  futuresPing: vi.fn(() => Promise.resolve({})),
  futuresCandles: vi.fn(),
  futuresFundingRate: vi.fn(),
}));

vi.mock('./binance/UsdmClient', () => ({
  createUsdmClient: vi.fn(() => mockClient),
}));

import { BinanceExchange } from './BinanceAdapter';
import { publicBinanceConnection } from '../config/views';
import { createPublicOnlyExchange } from './PublicOnlyExchange';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

describe('BinanceExchange public history (trend-ensemble shadow)', () => {
  it('pages klines from a start time and maps them to numbers', async () => {
    mockClient.futuresCandles.mockResolvedValueOnce([
      {
        openTime: 1_700_000_000_000,
        closeTime: 1_700_003_599_999,
        open: '1.5',
        high: '2',
        low: '1',
        close: '1.75',
        volume: '10',
      },
    ]);
    const exchange = new BinanceExchange(logger, publicBinanceConnection('mainnet'));
    const klines = await exchange.getKlinesRange('BTCUSDT', '1h', 1_700_000_000_000, 1500);
    expect(mockClient.futuresCandles).toHaveBeenCalledWith({
      symbol: 'BTCUSDT',
      interval: '1h',
      startTime: 1_700_000_000_000,
      limit: 1500,
    });
    expect(klines).toEqual([
      {
        openTime: 1_700_000_000_000,
        closeTime: 1_700_003_599_999,
        open: 1.5,
        high: 2,
        low: 1,
        close: 1.75,
        volume: 10,
      },
    ]);
  });

  it('reads public funding history, also through the keyless public-only exchange', async () => {
    mockClient.futuresFundingRate.mockResolvedValueOnce([
      { symbol: 'BTCUSDT', fundingTime: 1_700_000_000_003, fundingRate: '0.00010000' },
    ]);
    const exchange = createPublicOnlyExchange(
      new BinanceExchange(logger, publicBinanceConnection('mainnet')),
      { paperEquityUsdt: 1000 },
    );
    await expect(exchange.getFundingRateHistory('BTCUSDT', 1, 1000)).resolves.toEqual([
      { fundingTime: 1_700_000_000_003, fundingRate: 0.0001 },
    ]);
    expect(mockClient.futuresFundingRate).toHaveBeenCalledWith({
      symbol: 'BTCUSDT',
      startTime: 1,
      limit: 1000,
    });
  });
});
