import type { USDTAccountSnapshot } from './Exchange';

/**
 * Keyless shadow/off exchange: a decorator that never reaches a signed Binance endpoint.
 *
 * Used when `bot.mode` is shadow/off and the selected environment has no API credentials.
 * Public market data (candles, depth, aggTrades, mark price, funding, server time) is
 * forwarded unchanged. Every signed method is answered locally instead:
 * - account reads describe a flat paper account (no positions, no orders, no fills) whose
 *   wallet/equity is `execution.shadow_paper_equity_usdt`;
 * - lookups that return "unknown" by contract (null) return null;
 * - mutations and metadata that need signed endpoints reject with
 *   ACCOUNT_READS_DISABLED_NO_CREDENTIALS (shadow never sends orders anyway).
 * The session starts the server clock only: no account pre-warm and no user-data stream.
 */
export const ACCOUNT_READS_DISABLED_NO_CREDENTIALS = 'ACCOUNT_READS_DISABLED_NO_CREDENTIALS';

/** Signed reads whose "no evidence" answer is null. */
const NULL_READS = [
  'readActivePosition',
  'readFreshActivePosition',
  'readMarketOpenByClientOrderId',
  'readRecoverableEntryPosition',
  'readMarketOpenEvidence',
  'readStopCloseByClientOrderId',
  'readTriggeredStop',
  'readStopCloseState',
  'readMarketCloseByClientOrderId',
  'readCancelTarget',
  'openStopForSide',
  'readLiquidationPrice',
  'readMicroBurstEntryRisk',
  'readMicroBurstExitCosts',
  'readMicroBurstSettlement',
  'readHistoricalMicroClose',
  'readHistoricalMicroSettlement',
  'readMicroFlatAndOpenOrders',
] as const;

/** Signed reads whose "nothing there" answer is an empty list. */
const EMPTY_LIST_READS = ['listCloseOrdersForSide', 'getRecentFills'] as const;

/** Mutations and signed metadata: always rejected, never forwarded. */
export const PUBLIC_ONLY_REJECTED_METHODS = [
  'getSymbolFilters',
  'setLeverage',
  'ensureMarginType',
  'prewarm',
  'marketOpen',
  'placeStopClose',
  'placeTpClose',
  'sendStopCloseOnce',
  'sendMarketCloseOnce',
  'closeSideMarketSafe',
  'cancelOrderById',
  'cancelAllOrders',
  'cancelOrdersByIds',
  'cancelCloseOrdersForSide',
  'cancelStopOrdersForSide',
] as const;

/** Every method answered locally (exported for tests and audits). */
export const PUBLIC_ONLY_SIGNED_METHODS: readonly string[] = [
  ...NULL_READS,
  ...EMPTY_LIST_READS,
  ...PUBLIC_ONLY_REJECTED_METHODS,
  'getUSDTBalance',
  'getUSDTAccountSnapshot',
  'hasOpenPosition',
  'startSession',
];

export interface PublicOnlyExchangeOptions {
  /** `execution.shadow_paper_equity_usdt`. */
  paperEquityUsdt: number;
}

export function createPublicOnlyExchange<T extends object>(
  target: T,
  options: PublicOnlyExchangeOptions,
): T {
  const equity = options.paperEquityUsdt;
  if (!(Number.isFinite(equity) && equity > 0)) throw new Error('PAPER_EQUITY_INVALID');
  const snapshot: USDTAccountSnapshot = Object.freeze({
    walletBalance: equity,
    availableBalance: equity,
    unrealizedPnlTotal: 0,
    equityTotal: equity,
  });
  const reject = (method: string) => () =>
    Promise.reject(new Error(`${ACCOUNT_READS_DISABLED_NO_CREDENTIALS}:${method}`));
  const overrides: Record<string, unknown> = {
    getUSDTBalance: async () => equity,
    getUSDTAccountSnapshot: async () => ({ ...snapshot }),
    hasOpenPosition: async () => false,
    startSession: async () => {
      const startClock = (target as { startClock?: () => Promise<void> }).startClock;
      if (typeof startClock === 'function') await startClock.call(target);
    },
    accountReadsDisabled: true,
  };
  for (const method of NULL_READS) overrides[method] = async () => null;
  for (const method of EMPTY_LIST_READS) overrides[method] = async () => [];
  for (const method of PUBLIC_ONLY_REJECTED_METHODS) overrides[method] = reject(method);

  return new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === 'string' && Object.hasOwn(overrides, property))
        return overrides[property];
      const value = Reflect.get(object, property, receiver);
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}
