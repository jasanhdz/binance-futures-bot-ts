import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RawWebSocket } from '../market-data/MarketDataHub';
import type { Exchange, IdentifiedStopRequest } from './Exchange';
import { definiteStopRejectionCode } from '../execution/DurableStopCoordinator';
import { ServerClock } from './ServerClock';
import { UserDataStream } from './UserDataStream';
import {
  binanceStopRejection,
  createFaultInjectingExchange,
  dropSocketsOnce,
  skewedLocalClock,
} from './TestnetFaultInjection';

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const stop = (clientOrderId = 'bot_sl_a'): IdentifiedStopRequest => ({
  symbol: 'BTCUSDT',
  side: 'LONG',
  positionSide: 'BOTH',
  triggerPrice: 99_000,
  closePosition: true,
  workingType: 'MARK_PRICE',
  clientOrderId,
});

function fakeExchange() {
  const real = {
    wsManager: { tag: 'ws' },
    counter: 0,
    sendStopCloseOnce: vi.fn(async (request: IdentifiedStopRequest) => ({
      clientOrderId: request.clientOrderId,
      orderId: '42',
    })),
    readStopCloseByClientOrderId: vi.fn(async (request: IdentifiedStopRequest) => ({
      clientOrderId: request.clientOrderId,
      orderId: '42',
    })),
    getServerTime: vi.fn(async function (this: { counter: number }) {
      this.counter += 1;
      return 1_000;
    }),
  };
  return { real, exchange: real as unknown as Exchange };
}

class FakeWebSocket implements RawWebSocket {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ code: 1006 });
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('reject_next_stops', () => {
  it('fails the next n stop placements as Binance -2021 without sending them', async () => {
    const { real, exchange } = fakeExchange();
    const log = logger();
    const faulty = createFaultInjectingExchange(
      exchange,
      { rejectNextStops: 2, delayStopConfirmationMs: 0 },
      log,
    );
    for (const id of ['a', 'b']) {
      const error = await faulty.sendStopCloseOnce!(stop(id)).catch((caught) => caught);
      // The durable stop coordinator classifies it exactly like a real -2021.
      expect(definiteStopRejectionCode(error)).toBe(-2021);
    }
    expect(real.sendStopCloseOnce).not.toHaveBeenCalled();
    await expect(faulty.sendStopCloseOnce!(stop('c'))).resolves.toEqual({
      clientOrderId: 'c',
      orderId: '42',
    });
    expect(real.sendStopCloseOnce).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      'testnet_fault_stop_rejected',
      expect.objectContaining({ code: -2021, remaining: 0 }),
    );
    expect(definiteStopRejectionCode(binanceStopRejection())).toBe(-2021);
  });
});

describe('delay_stop_confirmation_ms', () => {
  it('hides an accepted stop from confirmation reads for the configured time', async () => {
    const { real, exchange } = fakeExchange();
    let now = 10_000;
    const log = logger();
    const faulty = createFaultInjectingExchange(
      exchange,
      { rejectNextStops: 0, delayStopConfirmationMs: 5_000 },
      log,
      () => now,
    );
    // A stop that was never sent through the decorator is read normally.
    await expect(faulty.readStopCloseByClientOrderId!(stop('other'))).resolves.not.toBeNull();
    await faulty.sendStopCloseOnce!(stop());
    expect(real.sendStopCloseOnce).toHaveBeenCalledTimes(1);
    now += 4_999;
    await expect(faulty.readStopCloseByClientOrderId!(stop())).resolves.toBeNull();
    await expect(faulty.readStopCloseByClientOrderId!(stop())).resolves.toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      'testnet_fault_stop_confirmation_hidden',
      expect.objectContaining({ clientOrderId: 'bot_sl_a', delayStopConfirmationMs: 5_000 }),
    );
    now += 1;
    await expect(faulty.readStopCloseByClientOrderId!(stop())).resolves.toEqual({
      clientOrderId: 'bot_sl_a',
      orderId: '42',
    });
  });

  it('forwards every other member to the real adapter with its own `this`', async () => {
    const { real, exchange } = fakeExchange();
    const faulty = createFaultInjectingExchange(
      exchange,
      { rejectNextStops: 1, delayStopConfirmationMs: 1 },
      logger(),
    );
    expect((faulty as unknown as { wsManager: unknown }).wsManager).toBe(real.wsManager);
    await expect(faulty.getServerTime()).resolves.toBe(1_000);
    expect(real.counter).toBe(1);
  });
});

describe('dropSocketsOnce', () => {
  it('is the original factory when disabled', () => {
    const factory = (url: string) => new FakeWebSocket(url);
    expect(dropSocketsOnce(factory, { afterMs: 0, label: 'market_data', logger: logger() })).toBe(
      factory,
    );
  });

  it('closes the open sockets once, then leaves reconnects alone', () => {
    const timers: Array<() => void> = [];
    const log = logger();
    const factory = dropSocketsOnce((url) => new FakeWebSocket(url), {
      afterMs: 60_000,
      label: 'market_data',
      logger: log,
      setTimer: (fn, ms) => {
        expect(ms).toBe(60_000);
        timers.push(fn);
      },
    });
    const first = factory('wss://a') as FakeWebSocket;
    const second = factory('wss://b') as FakeWebSocket;
    expect(timers).toHaveLength(1);
    timers[0]();
    expect(first.closed && second.closed).toBe(true);
    expect(log.warn).toHaveBeenCalledWith('testnet_fault_ws_dropped', {
      stream: 'market_data',
      sockets: 2,
      afterMs: 60_000,
    });
    const reconnect = factory('wss://a') as FakeWebSocket;
    expect(timers).toHaveLength(1);
    expect(reconnect.closed).toBe(false);
  });

  it('drives the user-data stream through its backoff reconnect', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const log = logger();
    const stream = new UserDataStream({
      createListenKey: async () => 'key',
      keepAliveListenKey: async () => undefined,
      wsBaseUrl: 'wss://fstream.example/ws',
      webSocketFactory: dropSocketsOnce(
        (url) => {
          const socket = new FakeWebSocket(url);
          sockets.push(socket);
          return socket;
        },
        { afterMs: 90_000, label: 'user_data', logger: log },
      ),
      onEvent: () => undefined,
      logger: log,
      reconnect: { baseDelayMs: 500, maxDelayMs: 30_000, stableConnectionMs: 60_000 },
      random: () => 0.5,
    });
    await stream.start();
    sockets[0].onopen?.({});
    await vi.advanceTimersByTimeAsync(90_000);
    expect(sockets[0].closed).toBe(true);
    expect(log.warn).toHaveBeenCalledWith('user_data_ws_closed', { code: 1006 });
    expect(log.info).toHaveBeenCalledWith(
      'user_data_ws_reconnect_scheduled',
      expect.objectContaining({ attempt: 1 }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sockets[1].closed).toBe(false);
    await stream.stop();
  });
});

describe('clock_skew_ms', () => {
  it('skews the local clock and ServerClock measures and cancels the skew', async () => {
    let wall = 1_700_000_000_000;
    const local = skewedLocalClock(2_000, () => wall);
    expect(local()).toBe(wall + 2_000);
    const log = logger();
    const clock = new ServerClock({
      fetchServerTime: async () => {
        wall += 10; // 20 ms round trip, server answers at the midpoint
        const server = wall;
        wall += 10;
        return server;
      },
      intervalMs: 0,
      logger: log,
      localNow: local,
    });
    await clock.start();
    expect(clock.offsetMs).toBe(-2_000);
    expect(clock.now()).toBe(wall);
    expect(log.info).toHaveBeenCalledWith(
      'server_clock_synced',
      expect.objectContaining({ offsetMs: -2_000 }),
    );
  });
});
