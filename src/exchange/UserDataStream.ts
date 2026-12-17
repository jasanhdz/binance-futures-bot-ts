/**
 * Binance USDT-M user-data stream (listenKey).
 *
 *  - POST /fapi/v1/listenKey on every (re)connect (Binance returns the active key
 *    and extends it), then a WebSocket on `<ws base>/<listenKey>`;
 *  - PUT keepalive every `keepaliveIntervalMs` (default 30 min; keys expire after
 *    60 min without one); a keepalive rejected with -1125 recreates the key;
 *  - `listenKeyExpired` events recreate the key and reconnect;
 *  - disconnects reconnect with exponential backoff and full jitter (same policy as
 *    market data), reset after a stable connection, plus a proactive rotation
 *    before Binance's 24 h disconnect.
 *
 * Events are parsed and handed to `onEvent`; the stream owns no account state.
 */
import type { RawWebSocket } from '../market-data/MarketDataHub';
import {
  DEFAULT_RECONNECT_POLICY,
  fullJitterBackoffMs,
  type ReconnectPolicy,
} from '../market-data/CombinedMarketDataHub';
import { parseUserDataEvent, type UserDataEvent } from './AccountState';

export type UserDataStreamStatus = 'stopped' | 'connecting' | 'open' | 'reconnecting';

export interface UserDataStreamDeps {
  createListenKey(): Promise<string>;
  keepAliveListenKey(listenKey: string): Promise<void>;
  closeListenKey?(listenKey: string): Promise<void>;
  webSocketFactory(url: string): RawWebSocket;
  /** e.g. wss://fstream.binance.com/ws */
  wsBaseUrl: string;
  onEvent(event: UserDataEvent): void;
  onStatus?(status: UserDataStreamStatus): void;
  logger: {
    info(message: string, context?: unknown): void;
    warn(message: string, context?: unknown): void;
    error(message: string, context?: unknown): void;
  };
  keepaliveIntervalMs?: number;
  reconnect?: Partial<ReconnectPolicy>;
  random?: () => number;
}

export class UserDataStream {
  private status: UserDataStreamStatus = 'stopped';
  private listenKey?: string;
  private socket?: RawWebSocket;
  private generation = 0;
  private attempt = 0;
  private running = false;
  private keepaliveTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private stableTimer?: NodeJS.Timeout;
  private proactiveTimer?: NodeJS.Timeout;
  private readonly policy: ReconnectPolicy;
  private readonly random: () => number;
  private readonly metrics = { connects: 0, reconnects: 0, keepalives: 0, expiries: 0, events: 0 };

  constructor(private readonly deps: UserDataStreamDeps) {
    this.policy = { ...DEFAULT_RECONNECT_POLICY, ...deps.reconnect };
    this.random = deps.random ?? Math.random;
  }

  getStatus(): UserDataStreamStatus {
    return this.status;
  }

  health() {
    return { status: this.status, attempt: this.attempt, ...this.metrics };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.clearTimers();
    this.closeSocket();
    this.setStatus('stopped');
    const key = this.listenKey;
    this.listenKey = undefined;
    if (key && this.deps.closeListenKey)
      await this.deps
        .closeListenKey(key)
        .catch((error) =>
          this.deps.logger.warn('user_data_listen_key_close_failed', { error: String(error) }),
        );
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    this.setStatus(this.metrics.connects ? 'reconnecting' : 'connecting');
    let key: string;
    try {
      key = await this.deps.createListenKey();
      if (typeof key !== 'string' || !key) throw new Error('LISTEN_KEY_INVALID');
    } catch (error) {
      this.deps.logger.warn('user_data_listen_key_create_failed', { error: String(error) });
      this.scheduleReconnect();
      return;
    }
    if (!this.running) return;
    this.listenKey = key;
    this.metrics.connects++;
    this.startKeepalive();
    const generation = ++this.generation;
    let socket: RawWebSocket;
    try {
      socket = this.deps.webSocketFactory(`${this.deps.wsBaseUrl.replace(/\/$/, '')}/${key}`);
    } catch (error) {
      this.deps.logger.warn('user_data_ws_connect_failed', { error: String(error) });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    const current = () => this.running && this.socket === socket && this.generation === generation;
    socket.onopen = () => {
      if (!current()) return;
      this.setStatus('open');
      this.deps.logger.info('user_data_ws_open', { attempt: this.attempt });
      this.startLifetimeTimers(generation);
    };
    socket.onmessage = (event) => {
      if (!current()) return;
      const parsed = parseUserDataEvent(event.data);
      if (!parsed) {
        this.deps.logger.warn('user_data_ws_invalid_message', {});
        return;
      }
      if (parsed.type === 'LISTEN_KEY_EXPIRED') {
        this.metrics.expiries++;
        this.deps.logger.warn('user_data_listen_key_expired', {});
        this.listenKey = undefined;
        this.restart(0);
        return;
      }
      this.metrics.events++;
      if (
        parsed.type === 'ACCOUNT_UPDATE' ||
        parsed.type === 'ORDER_TRADE_UPDATE' ||
        parsed.type === 'ALGO_UPDATE'
      )
        this.deps.logger.info('user_data_event_received', describeUserDataEvent(parsed));
      try {
        this.deps.onEvent(parsed);
      } catch (error) {
        this.deps.logger.error('user_data_event_handler_failed', { error: String(error) });
      }
    };
    socket.onerror = (event) => {
      if (!current()) return;
      this.deps.logger.warn('user_data_ws_error', { error: String(event) });
      this.restart();
    };
    socket.onclose = (event) => {
      if (!current()) return;
      const code = (event as { code?: unknown } | undefined)?.code;
      this.deps.logger.warn('user_data_ws_closed', {
        code: typeof code === 'number' ? code : null,
      });
      this.socket = undefined;
      this.restart();
    };
  }

  /** Drops the socket and reconnects (with backoff unless an explicit delay is given). */
  private restart(delayMs?: number): void {
    this.closeSocket();
    this.clearLifetimeTimers();
    this.scheduleReconnect(delayMs);
  }

  private scheduleReconnect(delayMs?: number): void {
    if (!this.running || this.reconnectTimer) return;
    this.setStatus('reconnecting');
    const delay = delayMs ?? fullJitterBackoffMs(this.attempt, this.policy, this.random);
    if (delayMs === undefined) this.attempt++;
    this.metrics.reconnects++;
    this.deps.logger.info('user_data_ws_reconnect_scheduled', {
      attempt: this.attempt,
      delayMs: delay,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    const interval = this.deps.keepaliveIntervalMs ?? 30 * 60_000;
    this.keepaliveTimer = setInterval(() => void this.keepalive(), interval);
    this.keepaliveTimer.unref?.();
  }

  private async keepalive(): Promise<void> {
    const key = this.listenKey;
    if (!this.running || !key) return;
    try {
      await this.deps.keepAliveListenKey(key);
      this.metrics.keepalives++;
      this.deps.logger.info('user_data_keepalive_ok', { keepalives: this.metrics.keepalives });
    } catch (error) {
      const code = Number((error as { code?: unknown })?.code);
      this.deps.logger.warn('user_data_keepalive_failed', { error: String(error), code });
      // -1125: "This listenKey does not exist." → create a new key and reconnect.
      if (code === -1125 && this.listenKey === key) {
        this.listenKey = undefined;
        this.restart(0);
      }
    }
  }

  private startLifetimeTimers(generation: number): void {
    this.clearLifetimeTimers();
    this.stableTimer = setTimeout(() => {
      if (this.generation === generation) this.attempt = 0;
    }, this.policy.stableConnectionMs);
    this.stableTimer.unref?.();
    this.proactiveTimer = setTimeout(() => {
      if (this.generation !== generation) return;
      this.deps.logger.info('user_data_ws_proactive_reconnect', {});
      this.attempt = 0;
      this.restart(0);
    }, this.policy.proactiveReconnectMs);
    this.proactiveTimer.unref?.();
  }

  private clearLifetimeTimers(): void {
    if (this.stableTimer) clearTimeout(this.stableTimer);
    if (this.proactiveTimer) clearTimeout(this.proactiveTimer);
    this.stableTimer = undefined;
    this.proactiveTimer = undefined;
  }

  private clearTimers(): void {
    this.clearLifetimeTimers();
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.keepaliveTimer = undefined;
    this.reconnectTimer = undefined;
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.generation++;
    try {
      socket?.close();
    } catch {
      /* best effort */
    }
  }

  private setStatus(status: UserDataStreamStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.deps.onStatus?.(status);
  }
}

/** Compact, secret-free summary of an account/order event for the logs. */
function describeUserDataEvent(event: UserDataEvent): Record<string, unknown> {
  if (event.type === 'ORDER_TRADE_UPDATE') {
    const order = event.raw.o;
    return {
      type: event.type,
      symbol: order.s,
      orderType: order.o,
      execution: order.x,
      status: order.X,
      clientOrderId: order.c,
    };
  }
  if (event.type === 'ALGO_UPDATE') {
    const order = event.raw.o;
    return {
      type: event.type,
      symbol: order.s,
      orderType: order.o,
      status: order.X,
      clientOrderId: order.caid,
      algoId: order.aid,
      actualOrderId: order.ai,
    };
  }
  if (event.type === 'ACCOUNT_UPDATE')
    return {
      type: event.type,
      reason: event.raw.a.m ?? null,
      positions: (event.raw.a.P ?? []).map((position) => ({
        symbol: position.s,
        amount: position.pa,
      })),
    };
  return { type: event.type };
}
