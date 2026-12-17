import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_READS_DISABLED_NO_CREDENTIALS,
  createPublicOnlyExchange,
  PUBLIC_ONLY_REJECTED_METHODS,
  PUBLIC_ONLY_SIGNED_METHODS,
} from './PublicOnlyExchange';
import { accountReadsDisabled } from '../bootstrap/ApplicationInfrastructure';
import { secretsFromEnv } from '../config/secrets';

const PUBLIC_METHODS = [
  'getServerTime',
  'getServerTimeWithSignal',
  'getCandles',
  'getLastCandle',
  'getCachedCandles',
  'subscribeToCandles',
  'subscribeToKlineCandles',
  'subscribeToPartialDepth',
  'subscribeToDepthDiff',
  'subscribeToAggTrades',
  'getDepthSnapshot',
  'getMarkPrice',
  'getFundingRate',
  'getBasisSnapshot',
  'stopSession',
  'onAccountEvent',
] as const;

/** A target whose every method is a spy; signed ones fail like Binance without keys. */
function spyTarget() {
  const target: Record<string, any> = { clock: { now: () => 1 } };
  for (const method of PUBLIC_METHODS) target[method] = vi.fn(async () => `public:${method}`);
  for (const method of PUBLIC_ONLY_SIGNED_METHODS)
    target[method] = vi.fn(async () => {
      throw new Error('You need to pass an API key and secret');
    });
  target.startClock = vi.fn(async function (this: unknown) {
    expect(this).toBe(target);
  });
  return target;
}

describe('createPublicOnlyExchange', () => {
  it('never calls a signed method of the target', async () => {
    const target = spyTarget();
    const exchange = createPublicOnlyExchange(target, { paperEquityUsdt: 1_000 }) as any;
    await exchange.startSession(['BTCUSDT']);
    expect(await exchange.hasOpenPosition('BTCUSDT', 'ANY')).toBe(false);
    for (const side of ['LONG', 'SHORT'])
      expect(await exchange.readActivePosition('BTCUSDT', side)).toBeNull();
    expect(await exchange.readFreshActivePosition('BTCUSDT', 'LONG')).toBeNull();
    expect(await exchange.listCloseOrdersForSide('BTCUSDT', 'LONG')).toEqual([]);
    expect(await exchange.getRecentFills('BTCUSDT')).toEqual([]);
    expect(await exchange.readLiquidationPrice('BTCUSDT', 'LONG')).toBeNull();
    expect(await exchange.readMicroBurstSettlement({})).toBeNull();
    expect(await exchange.readMicroFlatAndOpenOrders('BTCUSDT')).toBeNull();
    for (const method of PUBLIC_ONLY_REJECTED_METHODS)
      await expect(exchange[method]('BTCUSDT')).rejects.toThrow(
        `${ACCOUNT_READS_DISABLED_NO_CREDENTIALS}:${method}`,
      );
    for (const method of PUBLIC_ONLY_SIGNED_METHODS) expect(target[method]).not.toHaveBeenCalled();
    // The session only syncs the server clock (public /time): no pre-warm, no user-data stream.
    expect(target.startClock).toHaveBeenCalledTimes(1);
  });

  it('reports the configured paper equity as the account', async () => {
    const target = spyTarget();
    const exchange = createPublicOnlyExchange(target, { paperEquityUsdt: 2_500 }) as any;
    expect(await exchange.getUSDTBalance()).toBe(2_500);
    expect(await exchange.getUSDTAccountSnapshot()).toEqual({
      walletBalance: 2_500,
      availableBalance: 2_500,
      unrealizedPnlTotal: 0,
      equityTotal: 2_500,
    });
    expect(exchange.accountReadsDisabled).toBe(true);
    expect(target.getUSDTBalance).not.toHaveBeenCalled();
    expect(() => createPublicOnlyExchange(target, { paperEquityUsdt: 0 })).toThrow(
      'PAPER_EQUITY_INVALID',
    );
  });

  it('forwards public market data unchanged, bound to the target', async () => {
    const target = spyTarget();
    const exchange = createPublicOnlyExchange(target, { paperEquityUsdt: 1_000 }) as any;
    for (const method of PUBLIC_METHODS) {
      await expect(exchange[method]('BTCUSDT', '1m', 30)).resolves.toBe(`public:${method}`);
      expect(target[method]).toHaveBeenCalledWith('BTCUSDT', '1m', 30);
    }
    expect(exchange.clock.now()).toBe(1);
  });
});

describe('accountReadsDisabled', () => {
  const keyed = secretsFromEnv({ BINANCE_API_KEY: 'k', BINANCE_API_SECRET: 's' });
  const keyless = secretsFromEnv({});

  it('is true only for shadow/off without credentials for the venue', () => {
    expect(accountReadsDisabled('shadow', keyless, 'mainnet')).toBe(true);
    expect(accountReadsDisabled('off', keyless, 'testnet')).toBe(true);
    expect(accountReadsDisabled('shadow', keyed, 'mainnet')).toBe(false);
    expect(accountReadsDisabled('live', keyless, 'testnet')).toBe(false);
    const testnetOnly = secretsFromEnv({
      BINANCE_TESTNET_API_KEY: 'k',
      BINANCE_TESTNET_API_SECRET: 's',
    });
    expect(accountReadsDisabled('shadow', testnetOnly, 'testnet')).toBe(false);
    expect(accountReadsDisabled('shadow', testnetOnly, 'mainnet')).toBe(true);
  });
});
