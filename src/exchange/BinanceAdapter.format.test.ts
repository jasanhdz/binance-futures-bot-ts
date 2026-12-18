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
            { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '1000000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        },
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
  return exchange;
}

describe('BinanceExchange order parameter formatting', () => {
  beforeEach(() => {
    mockClient.futuresOrder.mockClear();
  });

  const order = (symbol: string, quantity: number, clientOrderId: string) => ({
    symbol,
    side: 'SELL' as const,
    quantity,
    reduceOnly: true,
    type: 'MARKET' as const,
    clientOrderId,
  });

  it('sends float-artifact quantities as step-precise decimals', async () => {
    const exchange = withFilters(new BinanceExchange(logger, publicBinanceConnection('mainnet')));
    await exchange.submitPortfolioOrderOnce(order('BTCUSDT', 0.1 + 0.2, 'te-1-BTCUSDT-c001'));
    expect(mockClient.futuresOrder).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: '0.300', reduceOnly: 'true' }),
    );
  });

  it('never sends exponent notation for step-1 quantities', async () => {
    const exchange = withFilters(new BinanceExchange(logger, publicBinanceConnection('mainnet')));
    await exchange.submitPortfolioOrderOnce(order('DOGEUSDT', 1234.9999999, 'te-1-DOGEUSDT-c001'));
    expect(mockClient.futuresOrder).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: '1234' }), // rounded down, never up
    );
    expect(logger.info).toHaveBeenCalledWith(
      'order_params_formatted',
      expect.objectContaining({
        symbol: 'DOGEUSDT',
        quantity: '1234',
        clientOrderId: 'te-1-DOGEUSDT-c001',
      }),
    );
  });

  it('sends an order ahead of queued reads (priority lane)', async () => {
    const exchange = withFilters(new BinanceExchange(logger, publicBinanceConnection('mainnet')));
    (exchange as any).hedgeCache = { value: false, at: Date.now() };
    await exchange.readPortfolioSymbolRules('BTCUSDT');
    let release!: () => void;
    const blocking = (exchange as any).enqueue(
      () => new Promise<void>((resolve) => (release = resolve)),
      1,
      'slow_read',
    );
    const queuedRead = vi.fn(async () => 'read');
    const waiting = (exchange as any).enqueue(queuedRead, 1, 'queued_read');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await exchange.submitPortfolioOrderOnce(order('BTCUSDT', 0.01, 'te-1-BTCUSDT-o001'));
    expect(mockClient.futuresOrder).toHaveBeenCalledTimes(1);
    expect(queuedRead).not.toHaveBeenCalled();
    release();
    await blocking;
    await expect(waiting).resolves.toBe('read');
  });
});
