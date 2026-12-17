import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockClient = vi.hoisted(() => ({
  futuresPing: vi.fn(() => Promise.resolve({})),
  futuresPositionMode: vi.fn(() => Promise.resolve({ dualSidePosition: false })),
  futuresOrder: vi.fn((payload: Record<string, unknown>) =>
    Promise.resolve({
      orderId: 7,
      symbol: payload.symbol,
      clientOrderId: payload.newClientOrderId,
      status: 'FILLED',
      executedQty: payload.quantity,
      avgPrice: '100',
    }),
  ),
}));

vi.mock('./binance/UsdmClient', () => ({ createUsdmClient: vi.fn(() => mockClient) }));

import { BinanceExchange } from './BinanceAdapter';
import { publicBinanceConnection } from '../config/views';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function withFilters(exchange: BinanceExchange) {
  (exchange as any).exchangeInfoCache = {
    ts: Date.now(),
    data: {
      symbols: [
        {
          symbol: 'DOGEUSDT',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.000010' },
            { filterType: 'LOT_SIZE', stepSize: '1' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '1' },
          ],
        },
        {
          symbol: 'BTCUSDT',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.10' },
            { filterType: 'LOT_SIZE', stepSize: '0.001' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' },
          ],
        },
      ],
    },
  };
  return exchange;
}

describe('BinanceExchange order parameter formatting', () => {
  beforeEach(() => {
    mockClient.futuresOrder.mockClear();
  });

  it('sends float-artifact quantities as step-precise decimals', async () => {
    const exchange = withFilters(new BinanceExchange(logger, publicBinanceConnection('mainnet')));
    await exchange.closeSideMarketSafe('BTCUSDT', 'LONG', 0.1 + 0.2, 'BOTH');
    expect(mockClient.futuresOrder).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: '0.300', reduceOnly: 'true' }),
    );
  });

  it('never sends exponent notation for tiny or step-1 quantities', async () => {
    const exchange = withFilters(new BinanceExchange(logger, publicBinanceConnection('mainnet')));
    await exchange.marketOpen('DOGEUSDT', 'SHORT', 1234.9999999, 'se_format_test');
    expect(mockClient.futuresOrder).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: '1234' }), // rounded down, never up
    );
    expect(logger.info).toHaveBeenCalledWith('order_params_formatted', {
      kind: 'MARKET_OPEN',
      symbol: 'DOGEUSDT',
      quantity: '1234',
      clientOrderId: 'se_format_test',
    });
    // Without cached filters the fallback is still a plain decimal.
    await exchange.closeSideMarketSafe('ETHUSDT', 'LONG', 1e-7, 'BOTH');
    expect(mockClient.futuresOrder).toHaveBeenLastCalledWith(
      expect.objectContaining({ quantity: '0.0000001' }),
    );
  });

  it('sends an order ahead of queued reads (priority lane)', async () => {
    const exchange = withFilters(new BinanceExchange(logger, publicBinanceConnection('mainnet')));
    (exchange as any).hedgeCache = { value: false, at: Date.now() };
    let release!: () => void;
    const blocking = (exchange as any).enqueue(
      () => new Promise<void>((resolve) => (release = resolve)),
      1,
      'slow_read',
    );
    const queuedRead = vi.fn(async () => 'read');
    const waiting = (exchange as any).enqueue(queuedRead, 1, 'queued_read');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await exchange.marketOpen('BTCUSDT', 'LONG', 0.01, 'se_priority_test');
    expect(mockClient.futuresOrder).toHaveBeenCalledTimes(1);
    expect(queuedRead).not.toHaveBeenCalled();
    release();
    await blocking;
    await expect(waiting).resolves.toBe('read');
  });
});
