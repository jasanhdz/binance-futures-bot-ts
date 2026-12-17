/**
 * Contract of the in-house market streams (CombinedMarketDataHub + WebSocketManager,
 * which never used binance-api-node) against Binance-format payloads, and of the
 * `ws` transport against a loopback server (server ping → automatic pong, close codes).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { CombinedMarketDataHub } from '../../market-data/CombinedMarketDataHub';
import type { RawWebSocket } from '../../market-data/MarketDataHub';
import { WebSocketManager } from '../../market-data/WebSocketManager';
import { createWsWebSocket } from '../../market-data/WsWebSocketFactory';
import { AGG_TRADE, DEPTH_UPDATE, KLINE } from './fixtures/marketStreamEvents';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

class FakeWebSocket implements RawWebSocket {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  close() {}
  emit(value: unknown) {
    this.onmessage?.({ data: Buffer.from(JSON.stringify(value)) });
  }
}

afterEach(() => vi.useRealTimers());

describe('market streams with Binance-format payloads', () => {
  function setup() {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const hub = new CombinedMarketDataHub(logger, {
      isTestnet: false,
      webSocketFactory: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    const manager = new WebSocketManager(logger, { marketDataHub: hub });
    return { hub, manager, sockets };
  }

  it('routes aggTrade, depth diff and kline through the combined routes', () => {
    const { manager, sockets } = setup();
    const trades = vi.fn();
    const depth = vi.fn();
    const candles = vi.fn();
    manager.connectAggTrades('BTCUSDT', trades);
    manager.connectCandles('BTCUSDT', '1m', candles);
    manager.connectDepthDiff('BTCUSDT', '100ms', depth);
    vi.advanceTimersByTime(0);

    const urls = sockets.map((socket) => socket.url).sort();
    expect(urls).toEqual([
      'wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade/btcusdt@kline_1m',
      'wss://fstream.binance.com/public/stream?streams=btcusdt@depth@100ms',
    ]);
    const market = sockets.find((socket) => socket.url.includes('/market/'))!;
    const publicRoute = sockets.find((socket) => socket.url.includes('/public/'))!;
    market.onopen?.({});
    publicRoute.onopen?.({});

    market.emit(AGG_TRADE);
    expect(trades).toHaveBeenCalledWith(
      expect.objectContaining({
        isBuyerMaker: true,
        price: '0.001',
        quantity: '100',
        // NormalizedMarketEvents uses the trade time (T) as the event time of an aggTrade.
        eventTime: 123_456_785,
        tradeTime: 123_456_785,
        aggregateTradeId: 5_933_014,
        firstTradeId: 100,
        lastTradeId: 105,
      }),
    );

    market.emit(KLINE);
    expect(candles).toHaveBeenCalledWith({
      startTime: 1_638_747_660_000,
      closeTime: 1_638_747_719_999,
      open: '0.0010',
      high: '0.0025',
      low: '0.0015',
      close: '0.0020',
      volume: '1000',
      baseAssetVolume: '500',
      buyVolume: '500',
    });

    publicRoute.emit(DEPTH_UPDATE);
    expect(depth).toHaveBeenCalledWith(
      expect.objectContaining({
        U: 157,
        u: 160,
        pu: 149,
        bids: [['0.0024', '10']],
        asks: [['0.0026', '100']],
        E: 123_456_789,
        T: 123_456_788,
      }),
    );
    manager.disconnectAll();
  });

  it('reconnects a dropped route with backoff and resubscribes the same streams', () => {
    const { manager, sockets } = setup();
    manager.connectAggTrades('BTCUSDT', vi.fn());
    vi.advanceTimersByTime(0);
    expect(sockets).toHaveLength(1);
    sockets[0].onopen?.({});
    sockets[0].onclose?.({ code: 1006 });
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].url).toBe(sockets[0].url);
    manager.disconnectAll();
  });
});

describe('ws transport (loopback server)', () => {
  it('answers server pings with pongs and reports the close code', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const pong = new Promise<Buffer>((resolve) =>
      server.once('connection', (socket) => {
        socket.once('pong', (data) => resolve(data));
        socket.ping(Buffer.from('binance-ping'));
      }),
    );
    const socket = createWsWebSocket(`ws://127.0.0.1:${port}/ws`);
    const opened = new Promise<void>((resolve) => {
      socket.onopen = () => resolve();
    });
    const closed = new Promise<unknown>((resolve) => {
      socket.onclose = (event) => resolve(event);
    });
    await opened;
    expect((await pong).toString()).toBe('binance-ping');
    for (const client of server.clients) client.close(1001, 'going away');
    expect(await closed).toMatchObject({ code: 1001 });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
