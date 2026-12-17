import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockClient = vi.hoisted(() => ({
  futuresPing: vi.fn(async () => ({})),
  futuresTime: vi.fn(async () => ({ serverTime: Date.now() })),
  futuresAccountBalance: vi.fn(async () => [
    { asset: 'USDT', availableBalance: '1', balance: '1' },
  ]),
  futuresAccountInfo: vi.fn(
    async (): Promise<any> => ({
      canTrade: true,
      multiAssetsMargin: false,
      assets: [{ asset: 'USDT', walletBalance: '1', availableBalance: '1' }],
      positions: [{ symbol: 'ETHUSDT', positionAmt: '0', positionSide: 'BOTH', leverage: '5' }],
    }),
  ),
  futuresPositionMode: vi.fn(async () => ({ dualSidePosition: false })),
  futuresLeverage: vi.fn(async (p: any) => ({
    symbol: p.symbol,
    leverage: p.leverage,
    maxNotionalValue: '1000000',
  })),
  futuresOrder: vi.fn(async (p: any) => ({
    orderId: 1,
    symbol: p.symbol,
    clientOrderId: p.newClientOrderId,
    status: 'FILLED',
    executedQty: p.quantity,
    avgPrice: '2000',
  })),
}));
vi.mock('./binance/UsdmClient', () => ({ createUsdmClient: vi.fn(() => mockClient) }));

import { BinanceExchange } from './BinanceAdapter';
import { parseUserDataEvent } from './AccountState';
import { ACCOUNT_UPDATE_OPEN } from './fixtures/userDataEvents';
import { testBinanceConnection } from '../testing/testConfig';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function streamed() {
  const exchange = new BinanceExchange(logger, testBinanceConnection(), {
    accountStateMaxAgeMs: 30_000,
  });
  exchange.accountState.seed({
    observedAtMs: 1_700_000_000_000,
    canTrade: true,
    multiAssetsMargin: false,
    usdt: { walletBalance: 1_000, availableBalance: 990 },
    positions: [
      {
        symbol: 'ETHUSDT',
        positionSide: 'BOTH',
        positionAmt: 0,
        entryPrice: 0,
        unrealizedPnl: 0,
        marginType: 'isolated',
        isolatedWallet: 0,
      },
    ],
    leverage: { ETHUSDT: 5 },
  });
  exchange.accountState.setStreamHealthy(true);
  return exchange;
}

beforeEach(() => vi.clearAllMocks());

describe('BinanceExchange reads backed by the user-data stream', () => {
  it('serves balance and position reads without REST while the state is fresh', async () => {
    const exchange = streamed();
    expect(await exchange.getUSDTBalance()).toBe(990);
    expect(await exchange.getUSDTAccountSnapshot()).toMatchObject({
      walletBalance: 1_000,
      availableBalance: 990,
    });
    expect(await exchange.hasOpenPosition('ETHUSDT', 'ANY')).toBe(false);
    expect(await exchange.readActivePosition('ETHUSDT', 'LONG')).toBeNull();
    exchange.accountState.apply(parseUserDataEvent(ACCOUNT_UPDATE_OPEN)!);
    expect(await exchange.readActivePosition('ETHUSDT', 'LONG')).toMatchObject({
      qtyAbs: 0.05,
      entryPrice: 2000,
      leverage: 5,
    });
    expect(mockClient.futuresAccountBalance).not.toHaveBeenCalled();
    expect(mockClient.futuresAccountInfo).not.toHaveBeenCalled();
  });

  it('falls back to REST when the stream is down or the state is stale', async () => {
    const exchange = streamed();
    exchange.accountState.setStreamHealthy(false);
    expect(await exchange.getUSDTBalance()).toBe(1);
    expect(mockClient.futuresAccountBalance).toHaveBeenCalledTimes(1);
    expect(await exchange.readActivePosition('ETHUSDT', 'LONG')).toBeNull();
    expect(mockClient.futuresAccountInfo).toHaveBeenCalledTimes(1);
  });

  it('reads the position from REST right after an order until the stream reports it', async () => {
    const exchange = streamed();
    (exchange as any).hedgeCache = { value: false, at: Date.now() };
    await exchange.marketOpen('ETHUSDT', 'LONG', 0.05, 'se_stream_dirty');
    mockClient.futuresAccountInfo.mockResolvedValueOnce({
      canTrade: true,
      multiAssetsMargin: false,
      assets: [],
      positions: [
        {
          symbol: 'ETHUSDT',
          positionAmt: '0.05',
          entryPrice: '2000',
          positionSide: 'BOTH',
          leverage: '5',
        },
      ],
    });
    expect(await exchange.readActivePosition('ETHUSDT', 'LONG')).toMatchObject({ qtyAbs: 0.05 });
    expect(mockClient.futuresAccountInfo).toHaveBeenCalledTimes(1);
    // The fill's ACCOUNT_UPDATE (newer than the order) makes the stream authoritative again.
    exchange.accountState.apply(
      parseUserDataEvent({ ...ACCOUNT_UPDATE_OPEN, E: Date.now() + 60_000 })!,
    );
    expect(await exchange.readActivePosition('ETHUSDT', 'LONG')).toMatchObject({ qtyAbs: 0.05 });
    expect(mockClient.futuresAccountInfo).toHaveBeenCalledTimes(1);
  });

  it('first entry after a leverage change sees the new leverage before ACCOUNT_CONFIG_UPDATE (F5)', async () => {
    const exchange = streamed();
    (exchange as any).hedgeCache = { value: false, at: Date.now() };
    (exchange as any).getLeverageBrackets = async () => [
      {
        symbol: 'ETHUSDT',
        brackets: [
          {
            notionalFloor: 0,
            notionalCap: 50_000,
            initialLeverage: 50,
            maintMarginRatio: 0.004,
            cum: 0,
          },
        ],
      },
    ];
    (exchange as any).getExchangeInfoSnapshot = async () => ({
      symbols: [
        {
          symbol: 'ETHUSDT',
          marginAsset: 'USDT',
          quoteAsset: 'USDT',
          status: 'TRADING',
          liquidationFee: '0.0125',
        },
      ],
    });
    (exchange as any).cachedCommissionRate = async () => 0.0005;
    // The stream view still says 5x: the risk evidence is refused, with a logged reason.
    expect(await exchange.readMicroBurstEntryRisk('ETHUSDT', 1)).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      'micro_entry_risk_evidence_missing',
      expect.objectContaining({ reason: 'LEVERAGE_OR_MARGIN_MISMATCH', expectedLeverage: 1 }),
    );
    await exchange.setLeverage('ETHUSDT', 1);
    // No ACCOUNT_CONFIG_UPDATE yet: the REST-confirmed leverage is applied to the view.
    const evidence = await exchange.readMicroBurstEntryRisk('ETHUSDT', 1);
    expect(evidence).toMatchObject({ leverage: 1, marginType: 'ISOLATED' });
    expect(mockClient.futuresAccountInfo).not.toHaveBeenCalled();
  });
});
