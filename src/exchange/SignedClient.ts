/**
 * Applies the signed-request policy to the USDT-M client (binance/UsdmClient.ts):
 *  - `recvWindow` from `execution.recv_window_ms` on every signed futures call;
 *  - timestamps come from the client's `now` option (wired to ServerClock);
 *  - -1021 re-syncs the clock and retries once, except for order placement,
 *    which is never resent blindly (the caller reconciles by clientOrderId).
 */
import { withTimestampRecovery, type ServerClock } from './ServerClock';

/** Signed USDT-M endpoints of BinanceUsdmClient (listenKey calls are key-only, not signed). */
export const SIGNED_FUTURES_METHODS = new Set([
  'futuresOrder',
  'futuresBatchOrders',
  'futuresGetOrder',
  'futuresCancelOrder',
  'futuresCancelAllOpenOrders',
  'futuresCancelBatchOrders',
  'futuresOpenOrders',
  'futuresAllOrders',
  'futuresPositionRisk',
  'futuresLeverageBracket',
  'futuresAccountBalance',
  'futuresAccountInfo',
  'futuresUserTrades',
  'futuresPositionMode',
  'futuresPositionModeChange',
  'futuresLeverage',
  'futuresMarginType',
  'futuresPositionMargin',
  'futuresMarginHistory',
  'futuresIncome',
]);

/** New orders: a -1021 is surfaced to the durable ambiguity machinery, never resent here. */
export const NO_TIMESTAMP_RETRY_METHODS = new Set(['futuresOrder', 'futuresBatchOrders']);

export function withSignedRequestPolicy<T extends object>(
  client: T,
  options: { recvWindowMs: number; clock: () => Pick<ServerClock, 'sync'> | undefined },
): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property !== 'string' || typeof value !== 'function') return value;
      if (!SIGNED_FUTURES_METHODS.has(property)) return value;
      return (payload?: Record<string, unknown>) => {
        const send = () =>
          value.call(target, { ...(payload ?? {}), recvWindow: options.recvWindowMs });
        return withTimestampRecovery(
          options.clock(),
          send,
          !NO_TIMESTAMP_RETRY_METHODS.has(property),
        );
      };
    },
  });
}
