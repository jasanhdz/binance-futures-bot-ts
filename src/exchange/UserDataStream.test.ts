import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RawWebSocket } from '../market-data/MarketDataHub';
import { UserDataStream } from './UserDataStream';
import { createWsWebSocket, type WsSocket } from '../market-data/WsWebSocketFactory';
import { parseUserDataEvent } from './AccountState';
import {
  ACCOUNT_UPDATE_OPEN,
  LISTEN_KEY_EXPIRED,
  ORDER_TRADE_UPDATE_STOP_FILLED,
} from './fixtures/userDataEvents';

class FakeWebSocket implements RawWebSocket {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  close() {
    this.closed = true;
    this.onclose?.({ code: 1000 });
  }
  open() {
    this.onopen?.({});
  }
  send(value: unknown) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function harness(overrides: Partial<ConstructorParameters<typeof UserDataStream>[0]> = {}) {
  const sockets: FakeWebSocket[] = [];
  let keys = 0;
  const createListenKey = vi.fn(async () => `key-${++keys}`);
  const keepAliveListenKey = vi.fn(async (_key: string) => undefined);
  const closeListenKey = vi.fn(async (_key: string) => undefined);
  const events: unknown[] = [];
  const statuses: string[] = [];
  const stream = new UserDataStream({
    createListenKey,
    keepAliveListenKey,
    closeListenKey,
    wsBaseUrl: 'wss://fstream.example/ws',
    webSocketFactory: (url) => {
      const socket = new FakeWebSocket(url);
      sockets.push(socket);
      return socket;
    },
    onEvent: (event) => events.push(event),
    onStatus: (status) => statuses.push(status),
    logger,
    keepaliveIntervalMs: 30 * 60_000,
    reconnect: { baseDelayMs: 500, maxDelayMs: 30_000, stableConnectionMs: 60_000 },
    random: () => 0.5,
    ...overrides,
  });
  return { stream, sockets, createListenKey, keepAliveListenKey, closeListenKey, events, statuses };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('UserDataStream', () => {
  it('creates a listenKey, connects to <ws>/<key> and forwards parsed events', async () => {
    const h = harness();
    await h.stream.start();
    expect(h.sockets[0].url).toBe('wss://fstream.example/ws/key-1');
    h.sockets[0].open();
    h.sockets[0].send(ACCOUNT_UPDATE_OPEN);
    expect(h.events).toEqual([{ type: 'ACCOUNT_UPDATE', raw: ACCOUNT_UPDATE_OPEN }]);
    expect(h.statuses).toEqual(['connecting', 'open']);
    await h.stream.stop();
    expect(h.closeListenKey).toHaveBeenCalledWith('key-1');
    expect(h.stream.getStatus()).toBe('stopped');
  });

  it('logs a compact line per account/order event and per successful keepalive', async () => {
    vi.useFakeTimers();
    logger.info.mockClear();
    const h = harness({ keepaliveIntervalMs: 60_000 });
    await h.stream.start();
    h.sockets[0].open();
    h.sockets[0].send(ACCOUNT_UPDATE_OPEN);
    h.sockets[0].send(ORDER_TRADE_UPDATE_STOP_FILLED);
    expect(logger.info).toHaveBeenCalledWith(
      'user_data_event_received',
      expect.objectContaining({ type: 'ACCOUNT_UPDATE' }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      'user_data_event_received',
      expect.objectContaining({
        type: 'ORDER_TRADE_UPDATE',
        symbol: ORDER_TRADE_UPDATE_STOP_FILLED.o.s,
        status: ORDER_TRADE_UPDATE_STOP_FILLED.o.X,
      }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logger.info).toHaveBeenCalledWith('user_data_keepalive_ok', { keepalives: 1 });
    await h.stream.stop();
  });

  it('sends a keepalive every 30 minutes', async () => {
    vi.useFakeTimers();
    const h = harness();
    await h.stream.start();
    h.sockets[0].open();
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(h.keepAliveListenKey).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.keepAliveListenKey).toHaveBeenCalledExactlyOnceWith('key-1');
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(h.keepAliveListenKey).toHaveBeenCalledTimes(2);
    await h.stream.stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.keepAliveListenKey).toHaveBeenCalledTimes(2);
  });

  it('recreates the listenKey and reconnects on listenKeyExpired', async () => {
    vi.useFakeTimers();
    const h = harness();
    await h.stream.start();
    h.sockets[0].open();
    h.sockets[0].send(LISTEN_KEY_EXPIRED);
    expect(h.sockets[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.createListenKey).toHaveBeenCalledTimes(2);
    expect(h.sockets[1].url).toBe('wss://fstream.example/ws/key-2');
    expect(h.events).toEqual([]);
    await h.stream.stop();
  });

  it('recreates the key when a keepalive reports -1125 (key does not exist)', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.keepAliveListenKey.mockRejectedValueOnce(
      Object.assign(new Error('This listenKey does not exist.'), { code: -1125 }),
    );
    await h.stream.start();
    h.sockets[0].open();
    await vi.advanceTimersByTimeAsync(30 * 60_000 + 1);
    expect(h.createListenKey).toHaveBeenCalledTimes(2);
    expect(h.sockets).toHaveLength(2);
    await h.stream.stop();
  });

  it('reconnects with exponential full-jitter backoff and resets it after a stable connection', async () => {
    vi.useFakeTimers();
    const h = harness();
    await h.stream.start();
    const delays = () =>
      logger.info.mock.calls
        .filter(([message]) => message === 'user_data_ws_reconnect_scheduled')
        .map(([, context]) => (context as { delayMs: number }).delayMs);
    logger.info.mockClear();
    for (let i = 0; i < 3; i++) {
      h.sockets[h.sockets.length - 1].onclose?.({ code: 1006 });
      await vi.advanceTimersByTimeAsync(delays()[delays().length - 1]);
    }
    expect(delays()).toEqual([250, 500, 1_000]);
    h.sockets[3].open();
    await vi.advanceTimersByTimeAsync(60_000);
    h.sockets[3].onclose?.({ code: 1006 });
    expect(delays()[delays().length - 1]).toBe(250);
    await h.stream.stop();
  });

  it('retries listenKey creation failures with backoff', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.createListenKey.mockRejectedValueOnce(new Error('418'));
    await h.stream.start();
    expect(h.sockets).toHaveLength(0);
    expect(h.stream.getStatus()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(250);
    expect(h.sockets).toHaveLength(1);
    await h.stream.stop();
  });

  it('processes Buffer payloads from the real ws wrapper (testnet 2026-12, F4)', async () => {
    const listeners = new Map<string, (...args: any[]) => void>();
    const wsSocket: WsSocket = {
      close: () => listeners.get('close')?.(1000, Buffer.from('')),
      on: (event: string, listener: (...args: any[]) => void) => listeners.set(event, listener),
    } as WsSocket;
    const h = harness({ webSocketFactory: (url) => createWsWebSocket(url, () => wsSocket) });
    await h.stream.start();
    listeners.get('open')!();
    // ws v8 hands text frames over as Buffer.
    listeners.get('message')!(Buffer.from(JSON.stringify(ORDER_TRADE_UPDATE_STOP_FILLED)));
    listeners.get('message')!(Buffer.from(JSON.stringify(ACCOUNT_UPDATE_OPEN)));
    expect(h.events.map((event) => (event as { type: string }).type)).toEqual([
      'ORDER_TRADE_UPDATE',
      'ACCOUNT_UPDATE',
    ]);
    expect(logger.warn).not.toHaveBeenCalledWith('user_data_ws_invalid_message', {});
    await h.stream.stop();
  });

  it('parses raw UTF-8 bytes as well as text', () => {
    expect(parseUserDataEvent(Buffer.from(JSON.stringify(ACCOUNT_UPDATE_OPEN)))).toEqual({
      type: 'ACCOUNT_UPDATE',
      raw: ACCOUNT_UPDATE_OPEN,
    });
  });
});
