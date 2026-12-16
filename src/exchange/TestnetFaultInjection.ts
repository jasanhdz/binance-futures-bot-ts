/**
 * Testnet-only fault injection (YAML `testnet_faults`, docs/TESTNET_VALIDATION.md).
 *
 * Some live failure paths cannot be triggered on demand on Binance testnet: a
 * -2021 stop rejection, a stop whose confirmation is late, a dropped socket, a
 * skewed local clock. These decorators inject them at the adapter boundary so
 * the REAL execution, protection and reconnect code reacts to them:
 *
 *  - `createFaultInjectingExchange` wraps the Exchange port (stop placement and
 *    stop confirmation reads);
 *  - `dropSocketsOnce` wraps a WebSocket factory (market data or user-data stream);
 *  - `skewedLocalClock` is the local clock handed to ServerClock.
 *
 * Nothing here is referenced by domain, execution or position code: the composition
 * root wires it only when a fault is active, and the schema rejects any active fault
 * on mainnet. Every injected fault is logged as `testnet_fault_*`.
 */
import type { Exchange, IdentifiedStopRequest, StopOrderReceipt } from './Exchange';
import type { RawWebSocket } from '../market-data/MarketDataHub';
import type { Logger } from '../observability/Logger';

export interface ExchangeFaults {
  /** The next n `sendStopCloseOnce` calls fail with Binance -2021 without being sent. */
  rejectNextStops: number;
  /** A stop accepted less than this long ago reads as "not visible" (null). */
  delayStopConfirmationMs: number;
}

/** Same shape as a Binance -2021 error from the REST client (code on the error and the body). */
export function binanceStopRejection(): Error & { code: number } {
  const body = '{"code":-2021,"msg":"Order would immediately trigger."}';
  return Object.assign(new Error(`TESTNET_FAULT_INJECTED: 400 ${body}`), {
    code: -2021,
    status: 400,
    response: { status: 400, data: { code: -2021, msg: body } },
    testnetFault: 'reject_next_stops',
  });
}

/**
 * Decorates the Exchange port. Only the stop placement / confirmation methods are
 * intercepted; every other member (methods and properties such as `wsManager`) is
 * forwarded to the real adapter unchanged.
 */
export function createFaultInjectingExchange<T extends Exchange>(
  exchange: T,
  faults: ExchangeFaults,
  logger: Logger,
  now: () => number = Date.now,
): T {
  let rejectionsLeft = Math.max(0, Math.floor(faults.rejectNextStops));
  const acceptedAt = new Map<string, number>();
  const hiddenLogged = new Set<string>();

  const sendStopCloseOnce = async (request: IdentifiedStopRequest): Promise<StopOrderReceipt> => {
    if (rejectionsLeft > 0) {
      rejectionsLeft -= 1;
      logger.warn('testnet_fault_stop_rejected', {
        symbol: request.symbol,
        side: request.side,
        clientOrderId: request.clientOrderId,
        code: -2021,
        remaining: rejectionsLeft,
      });
      throw binanceStopRejection();
    }
    if (!exchange.sendStopCloseOnce) throw new Error('STOP_CAPABILITY_MISSING');
    const receipt = await exchange.sendStopCloseOnce(request);
    if (faults.delayStopConfirmationMs > 0) acceptedAt.set(request.clientOrderId, now());
    return receipt;
  };

  const readStopCloseByClientOrderId = async (
    request: IdentifiedStopRequest,
  ): Promise<StopOrderReceipt | null> => {
    const accepted = acceptedAt.get(request.clientOrderId);
    if (accepted !== undefined) {
      const elapsedMs = now() - accepted;
      if (elapsedMs < faults.delayStopConfirmationMs) {
        if (!hiddenLogged.has(request.clientOrderId)) {
          hiddenLogged.add(request.clientOrderId);
          logger.warn('testnet_fault_stop_confirmation_hidden', {
            symbol: request.symbol,
            clientOrderId: request.clientOrderId,
            delayStopConfirmationMs: faults.delayStopConfirmationMs,
          });
        }
        return null;
      }
      acceptedAt.delete(request.clientOrderId);
    }
    if (!exchange.readStopCloseByClientOrderId) return null;
    return exchange.readStopCloseByClientOrderId(request);
  };

  const overrides: Record<PropertyKey, unknown> = {};
  if (exchange.sendStopCloseOnce) overrides.sendStopCloseOnce = sendStopCloseOnce;
  if (exchange.readStopCloseByClientOrderId)
    overrides.readStopCloseByClientOrderId = readStopCloseByClientOrderId;

  return new Proxy(exchange, {
    get(target, property) {
      if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property];
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Wraps a WebSocket factory: `afterMs` after the first socket is created, every
 * socket created through the factory that is still open is closed once (as a
 * network drop would), so the owner's reconnect/backoff path runs. Later sockets
 * (the reconnects) are left alone.
 */
export function dropSocketsOnce(
  factory: (url: string) => RawWebSocket,
  options: {
    afterMs: number;
    label: 'market_data' | 'user_data';
    logger: Logger;
    setTimer?: (fn: () => void, ms: number) => unknown;
  },
): (url: string) => RawWebSocket {
  if (!(options.afterMs > 0)) return factory;
  const setTimer =
    options.setTimer ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
  const open = new Set<RawWebSocket>();
  let armed = false;
  let fired = false;
  return (url) => {
    const socket = factory(url);
    if (fired) return socket;
    open.add(socket);
    if (!armed) {
      armed = true;
      setTimer(() => {
        fired = true;
        const victims = [...open];
        open.clear();
        options.logger.warn('testnet_fault_ws_dropped', {
          stream: options.label,
          sockets: victims.length,
          afterMs: options.afterMs,
        });
        for (const victim of victims) {
          try {
            victim.close();
          } catch {
            /* already closed */
          }
        }
      }, options.afterMs);
    }
    return socket;
  };
}

/** Local wall clock shifted by `skewMs` (what ServerClock must measure and correct). */
export function skewedLocalClock(skewMs: number, now: () => number = Date.now): () => number {
  return () => now() + skewMs;
}
