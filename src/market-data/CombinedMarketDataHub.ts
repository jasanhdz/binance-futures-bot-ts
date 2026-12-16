import { type Logger } from '../observability/Logger';
import { processLocalCausalSequence } from './LocalCausalWatermark';
import {
  type MarketDataEndpointConfig,
  type MarketDataEndpointDescriptor,
  combinedStreamWebSocketUrl,
  resolveMarketDataEndpoint,
} from './MarketDataEndpoints';
import type { RawWebSocket } from './MarketDataHub';

type Stream = {
  consumers: Set<(message: any) => void>;
  statuses: Set<(status: 'connecting' | 'open' | 'reconnecting') => void>;
  status: 'connecting' | 'open' | 'reconnecting';
  lastMessageAtMs?: number;
  reconnectCount: number;
};

type Route = {
  descriptor: MarketDataEndpointDescriptor;
  streams: Map<string, Stream>;
  socket?: RawWebSocket;
  socketGeneration: number;
  socketCreatedAtMs?: number;
  openedAtMs?: number;
  lastMessageAtMs?: number;
  socketOpenTimeout?: NodeJS.Timeout;
  openTimer?: NodeJS.Timeout;
  reconnectTimer?: NodeJS.Timeout;
  /** Resets the backoff once the connection has been open `stableConnectionMs`. */
  stableTimer?: NodeJS.Timeout;
  /** Reconnects before Binance's 24 h forced disconnect. */
  proactiveTimer?: NodeJS.Timeout;
  /** Consecutive reconnects without a stable connection (backoff exponent). */
  attempt: number;
  intentionallyClosed: boolean;
};

/** WebSocket reconnect policy (YAML `market_data:`). */
export interface ReconnectPolicy {
  /** Attempt n waits random(0, min(maxDelayMs, baseDelayMs * 2^n)). */
  baseDelayMs: number;
  maxDelayMs: number;
  /** An open connection this old resets the attempt counter. */
  stableConnectionMs: number;
  /** Proactive reconnect age (Binance force-closes connections at 24 h). */
  proactiveReconnectMs: number;
}

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = {
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  stableConnectionMs: 60_000,
  proactiveReconnectMs: 23 * 3_600_000,
};

/**
 * Exponential backoff with full jitter (AWS architecture blog): a uniformly random
 * delay in [0, min(cap, base * 2^attempt)). Spreads reconnects of many clients and
 * of our own routes instead of retrying in lockstep.
 */
export function fullJitterBackoffMs(
  attempt: number,
  policy: Pick<ReconnectPolicy, 'baseDelayMs' | 'maxDelayMs'>,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.min(attempt, 30));
  return Math.floor(Math.min(1, Math.max(0, random())) * ceiling);
}

/** Multiplexes public and market feeds into one socket per Binance route. */
export class CombinedMarketDataHub {
  private readonly causalSequence = processLocalCausalSequence();
  private readonly endpoint: MarketDataEndpointConfig;
  private readonly reconnectPolicy: ReconnectPolicy;
  private readonly random: () => number;
  private readonly watchdogTimeoutMs: number;
  private readonly webSocketFactory: (url: string) => RawWebSocket;
  private readonly routes = new Map<string, Route>();
  private readonly watchdogTimer: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly logger: Logger,
    config: {
      endpoint?: MarketDataEndpointConfig;
      isTestnet?: boolean;
      reconnect?: Partial<ReconnectPolicy>;
      /** Jitter source (tests). */
      random?: () => number;
      watchdogTimeoutMs?: number;
      webSocketFactory: (url: string) => RawWebSocket;
    },
  ) {
    this.endpoint = config.endpoint ?? resolveMarketDataEndpoint(config.isTestnet ?? false);
    this.reconnectPolicy = { ...DEFAULT_RECONNECT_POLICY, ...config.reconnect };
    this.random = config.random ?? Math.random;
    this.watchdogTimeoutMs = config.watchdogTimeoutMs ?? 60_000;
    this.webSocketFactory = config.webSocketFactory;
    this.watchdogTimer = setInterval(() => this.checkHealth(), 5_000);
  }

  subscribe(
    stream: string,
    descriptor: MarketDataEndpointDescriptor,
    consumer: (message: any) => void,
    onStatus?: (status: Stream['status']) => void,
  ): () => void {
    let route = this.routes.get(descriptor.accessMode);
    if (!route) {
      route = {
        descriptor,
        streams: new Map(),
        socketGeneration: 0,
        attempt: 0,
        intentionallyClosed: false,
      };
      this.routes.set(descriptor.accessMode, route);
    }
    let entry = route.streams.get(stream);
    if (!entry) {
      entry = {
        consumers: new Set(),
        statuses: new Set(),
        status: 'connecting',
        reconnectCount: 0,
      };
      route.streams.set(stream, entry);
      if (route.socket) {
        // Combined URLs are immutable. Rebuild the route socket so the new
        // stream is actually subscribed, while invalidating callbacks from
        // the previous socket.
        this.closeSocket(route, false);
      }
      if (!route.reconnectTimer) this.scheduleOpen(route);
    }
    entry.consumers.add(consumer);
    if (onStatus) entry.statuses.add(onStatus);
    return () => {
      const current = route!.streams.get(stream);
      if (!current) return;
      current.consumers.delete(consumer);
      if (onStatus) current.statuses.delete(onStatus);
      if (!current.consumers.size) route!.streams.delete(stream);
      if (!route!.streams.size) {
        if (route!.openTimer) clearTimeout(route!.openTimer);
        if (route!.socketOpenTimeout) clearTimeout(route!.socketOpenTimeout);
        if (route!.reconnectTimer) clearTimeout(route!.reconnectTimer);
        this.clearLifetimeTimers(route!);
        route!.intentionallyClosed = true;
        this.closeSocket(route!, true);
        this.routes.delete(descriptor.accessMode);
      }
    };
  }

  getHealth() {
    return [...this.routes.values()].flatMap((route) =>
      [...route.streams.entries()].map(([stream, entry]) => ({
        stream,
        consumers: entry.consumers.size,
        status: entry.status,
        lastMessageAtMs: entry.lastMessageAtMs,
        reconnectCount: entry.reconnectCount,
      })),
    );
  }

  reconnectAll(): void {
    for (const route of this.routes.values()) this.reconnect(route);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.watchdogTimer);
    for (const route of this.routes.values()) {
      if (route.openTimer) clearTimeout(route.openTimer);
      if (route.socketOpenTimeout) clearTimeout(route.socketOpenTimeout);
      if (route.reconnectTimer) clearTimeout(route.reconnectTimer);
      this.clearLifetimeTimers(route);
      route.intentionallyClosed = true;
      this.closeSocket(route, true);
    }
    this.routes.clear();
  }

  private scheduleOpen(route: Route): void {
    if (route.openTimer || this.closed) return;
    route.openTimer = setTimeout(() => {
      route.openTimer = undefined;
      this.open(route);
    }, 0);
  }

  private open(route: Route): void {
    if (this.closed || !route.streams.size || route.socket) return;
    for (const stream of route.streams.values()) {
      stream.status = 'connecting';
      for (const listener of stream.statuses) listener(stream.status);
    }
    const generation = ++route.socketGeneration;
    try {
      const socket = this.webSocketFactory(
        combinedStreamWebSocketUrl(this.endpoint, [...route.streams.keys()], route.descriptor),
      );
      route.socket = socket;
      route.socketCreatedAtMs = Date.now();
      route.socketOpenTimeout = setTimeout(() => {
        if (!this.isCurrentSocket(route!, socket, generation)) return;
        this.logger.warn('market_data_combined_ws_open_timeout', {
          route: route!.descriptor.accessMode,
          generation,
          elapsed: Date.now() - route!.socketCreatedAtMs!,
        });
        this.reconnect(route!);
      }, this.watchdogTimeoutMs);
      socket.onopen = () => {
        if (!this.isCurrentSocket(route, socket, generation)) return;
        if (route.socketOpenTimeout) clearTimeout(route.socketOpenTimeout);
        route.socketOpenTimeout = undefined;
        route.openedAtMs = Date.now();
        route.lastMessageAtMs = undefined;
        this.startLifetimeTimers(route, socket, generation);
        for (const stream of route!.streams.values()) {
          stream.status = 'open';
          stream.lastMessageAtMs = undefined;
          for (const listener of stream.statuses) listener(stream.status);
        }
        this.logger.info('market_data_combined_ws_open', { streams: [...route!.streams.keys()] });
      };
      socket.onmessage = (event) => this.handleMessage(route!, socket, generation, event.data);
      socket.onerror = (event) => {
        if (this.isCurrentSocket(route!, socket, generation)) {
          this.logger.warn('market_data_ws_error', { error: String(event) });
          this.reconnect(route!);
        }
      };
      socket.onclose = (event) => {
        if (!this.isCurrentSocket(route!, socket, generation)) return;
        if (route!.socketOpenTimeout) clearTimeout(route!.socketOpenTimeout);
        route!.socketOpenTimeout = undefined;
        const close = event && typeof event === 'object' ? (event as { code?: unknown }) : {};
        this.logger.warn('market_data_combined_ws_closed', {
          route: route.descriptor.accessMode,
          generation,
          code: typeof close.code === 'number' ? close.code : null,
          openedAtMs: route.openedAtMs,
          lastMessageAtMs: route.lastMessageAtMs,
          observedAtMs: Date.now(),
          streams: [...route.streams.keys()],
        });
        route!.socket = undefined;
        route!.socketCreatedAtMs = undefined;
        route!.openedAtMs = undefined;
        this.clearLifetimeTimers(route!);
        if (!route!.intentionallyClosed) this.scheduleReconnect(route!);
      };
    } catch (error) {
      this.logger.error('market_data_ws_connect_failed', { error: String(error) });
      route.socket = undefined;
      route.socketCreatedAtMs = undefined;
      route.openedAtMs = undefined;
      this.scheduleReconnect(route);
    }
  }

  private handleMessage(
    route: Route,
    socket: RawWebSocket,
    generation: number,
    raw: unknown,
  ): void {
    if (!this.isCurrentSocket(route, socket, generation)) return;
    try {
      const message = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(String(raw));
      const receivedAtMs = Date.now();
      route.lastMessageAtMs = receivedAtMs;
      const streamName =
        typeof message.stream === 'string' ? message.stream : [...route.streams.keys()][0];
      const stream = route.streams.get(streamName);
      if (!stream) return;
      stream.lastMessageAtMs = receivedAtMs;
      const payload = message.data ?? message;
      const causal = this.causalSequence.receive(generation);
      for (const consumer of stream.consumers) {
        try {
          consumer(
            payload !== null && typeof payload === 'object'
              ? { ...payload, receivedAtMs, localCausality: causal }
              : payload,
          );
        } catch (error) {
          this.logger.error('market_data_consumer_failed', {
            stream: streamName,
            error: String(error),
          });
        }
      }
    } catch (error) {
      this.logger.warn('market_data_ws_invalid_message', { error: String(error) });
    }
  }

  private reconnect(route: Route): void {
    this.closeSocket(route, false);
    this.scheduleReconnect(route);
  }

  private scheduleReconnect(route: Route, delayMs?: number): void {
    if (this.closed || !route.streams.size || route.reconnectTimer) return;
    for (const stream of route.streams.values()) {
      stream.status = 'reconnecting';
      stream.reconnectCount++;
      for (const listener of stream.statuses) listener(stream.status);
    }
    const delay = delayMs ?? fullJitterBackoffMs(route.attempt, this.reconnectPolicy, this.random);
    if (delayMs === undefined) route.attempt++;
    this.logger.info('market_data_ws_reconnect_scheduled', {
      route: route.descriptor.accessMode,
      attempt: route.attempt,
      delayMs: delay,
    });
    route.reconnectTimer = setTimeout(() => {
      route.reconnectTimer = undefined;
      this.open(route);
    }, delay);
  }

  /** Stable-connection backoff reset and the proactive (pre-24 h) reconnect. */
  private startLifetimeTimers(route: Route, socket: RawWebSocket, generation: number): void {
    this.clearLifetimeTimers(route);
    route.stableTimer = setTimeout(() => {
      route.stableTimer = undefined;
      if (this.isCurrentSocket(route, socket, generation)) route.attempt = 0;
    }, this.reconnectPolicy.stableConnectionMs);
    route.stableTimer.unref?.();
    route.proactiveTimer = setTimeout(() => {
      route.proactiveTimer = undefined;
      if (!this.isCurrentSocket(route, socket, generation)) return;
      this.logger.info('market_data_ws_proactive_reconnect', {
        route: route.descriptor.accessMode,
        ageMs: route.openedAtMs !== undefined ? Date.now() - route.openedAtMs : null,
      });
      // Planned rotation: reconnect at once, without growing the failure backoff.
      route.attempt = 0;
      this.closeSocket(route, false);
      this.scheduleReconnect(route, 0);
    }, this.reconnectPolicy.proactiveReconnectMs);
    route.proactiveTimer.unref?.();
  }

  private clearLifetimeTimers(route: Route): void {
    if (route.stableTimer) clearTimeout(route.stableTimer);
    if (route.proactiveTimer) clearTimeout(route.proactiveTimer);
    route.stableTimer = undefined;
    route.proactiveTimer = undefined;
  }

  private checkHealth(): void {
    if (this.closed) return;
    const now = Date.now();
    for (const route of this.routes.values()) {
      if (!route.socket) continue;
      const lastRouteActivityAtMs =
        route.lastMessageAtMs ?? route.openedAtMs ?? route.socketCreatedAtMs;
      if (
        lastRouteActivityAtMs !== undefined &&
        now - lastRouteActivityAtMs > this.watchdogTimeoutMs
      ) {
        this.logger.warn('market_data_combined_ws_stale', {
          route: route.descriptor.accessMode,
          elapsed: now - lastRouteActivityAtMs,
        });
        this.reconnect(route);
      }
    }
  }

  private isCurrentSocket(route: Route, socket: RawWebSocket, generation: number): boolean {
    return route.socket === socket && route.socketGeneration === generation;
  }

  private closeSocket(route: Route, intentionallyClosed: boolean): void {
    this.clearLifetimeTimers(route);
    const socket = route.socket;
    route.socket = undefined;
    route.socketGeneration++;
    if (route.socketOpenTimeout) clearTimeout(route.socketOpenTimeout);
    route.socketOpenTimeout = undefined;
    route.socketCreatedAtMs = undefined;
    route.openedAtMs = undefined;
    if (intentionallyClosed) route.intentionallyClosed = true;
    try {
      socket?.close();
    } catch {
      /* best-effort cleanup */
    }
  }
}
