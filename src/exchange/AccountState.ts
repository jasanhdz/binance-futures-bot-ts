/**
 * In-memory USDT-M account view fed by the user-data stream.
 *
 * REST stays the source of truth: the state is seeded from GET /fapi/v2/account at
 * session start and re-seeded periodically; stream events (ACCOUNT_UPDATE,
 * ORDER_TRADE_UPDATE, ACCOUNT_CONFIG_UPDATE) keep it current in between. Readers
 * must ask `isFresh()` and fall back to REST when it is not.
 *
 * After an order mutation on a symbol the symbol (and the USDT balance) is marked
 * "dirty" until an ACCOUNT_UPDATE newer than the mutation arrives, so a read made
 * right after a fill never sees the pre-fill position from the stream.
 */
import type { PositionInfo, USDTAccountSnapshot } from './Exchange';

// ─── Binance user-data event shapes (subset we use) ──────────────────────────

export interface RawAccountUpdate {
  e: 'ACCOUNT_UPDATE';
  E: number;
  T?: number;
  a: {
    m?: string;
    B?: { a: string; wb: string; cw: string; bc?: string }[];
    P?: {
      s: string;
      pa: string;
      ep: string;
      bep?: string;
      cr?: string;
      up: string;
      mt: 'isolated' | 'cross';
      iw: string;
      ps: 'BOTH' | 'LONG' | 'SHORT';
    }[];
  };
}

export interface RawOrderTradeUpdate {
  e: 'ORDER_TRADE_UPDATE';
  E: number;
  T?: number;
  o: {
    s: string;
    c: string;
    S: 'BUY' | 'SELL';
    o: string;
    q: string;
    p?: string;
    ap: string;
    sp?: string;
    x: string;
    X: string;
    i: number;
    l: string;
    z: string;
    L: string;
    N?: string;
    n?: string;
    T: number;
    t?: number;
    R: boolean;
    ot?: string;
    ps: 'BOTH' | 'LONG' | 'SHORT';
    cp?: boolean;
    rp?: string;
  };
}

export interface RawAccountConfigUpdate {
  e: 'ACCOUNT_CONFIG_UPDATE';
  E: number;
  ac?: { s: string; l: number };
}

/**
 * Conditional (algo) order update. Since Binance moved STOP_MARKET/TAKE_PROFIT_MARKET to
 * the Algo Service, a protective stop reports its lifecycle here (seen on testnet
 * 2026-12 when the stop was placed), not in ORDER_TRADE_UPDATE. Field names per the
 * USDⓈ-M user-data stream `ALGO_UPDATE` event; parsed defensively.
 */
export interface RawAlgoUpdate {
  e: 'ALGO_UPDATE';
  E: number;
  T?: number;
  o: {
    /** Symbol. */
    s: string;
    /** clientAlgoId. */
    caid?: string;
    /** algoId. */
    aid?: number | string;
    /** Algo status: NEW, CANCELED, TRIGGERING, TRIGGERED, FINISHED, REJECTED, EXPIRED. */
    X?: string;
    /** Order type (STOP_MARKET, TAKE_PROFIT_MARKET, ...). */
    o?: string;
    S?: 'BUY' | 'SELL';
    ps?: 'BOTH' | 'LONG' | 'SHORT';
    /** Trigger price. */
    tp?: string;
    /** Order id of the market order created when it triggered. */
    ai?: number | string;
    /** Average price / executed quantity of that order. */
    ap?: string;
    aq?: string;
    cp?: boolean;
    R?: boolean;
  };
}

export interface RawListenKeyExpired {
  e: 'listenKeyExpired';
  E: number | string;
  listenKey?: string;
}

export type UserDataEvent =
  | { type: 'ACCOUNT_UPDATE'; raw: RawAccountUpdate }
  | { type: 'ORDER_TRADE_UPDATE'; raw: RawOrderTradeUpdate }
  | { type: 'ACCOUNT_CONFIG_UPDATE'; raw: RawAccountConfigUpdate }
  | { type: 'ALGO_UPDATE'; raw: RawAlgoUpdate }
  | { type: 'LISTEN_KEY_EXPIRED'; raw: RawListenKeyExpired }
  | { type: 'OTHER'; eventType: string };

/** Parses one stream message (string, UTF-8 bytes or object); null for malformed input. */
export function parseUserDataEvent(message: unknown): UserDataEvent | null {
  // Defence in depth for F4: a socket wrapper that forwards raw bytes must not make
  // the account state silently ignore every event.
  if (message instanceof Uint8Array) message = Buffer.from(message).toString('utf8');
  let value: any = message;
  if (typeof message === 'string') {
    try {
      value = JSON.parse(message);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  // Combined-stream envelope: { stream, data }.
  if (value.data && typeof value.data === 'object' && typeof value.data.e === 'string')
    value = value.data;
  switch (value.e) {
    case 'ACCOUNT_UPDATE':
      return value.a && typeof value.E === 'number' ? { type: 'ACCOUNT_UPDATE', raw: value } : null;
    case 'ORDER_TRADE_UPDATE':
      return value.o && typeof value.o.s === 'string'
        ? { type: 'ORDER_TRADE_UPDATE', raw: value }
        : null;
    case 'ACCOUNT_CONFIG_UPDATE':
      return { type: 'ACCOUNT_CONFIG_UPDATE', raw: value };
    case 'ALGO_UPDATE':
      return value.o && typeof value.o.s === 'string' && typeof value.E === 'number'
        ? { type: 'ALGO_UPDATE', raw: value }
        : null;
    case 'listenKeyExpired':
      return { type: 'LISTEN_KEY_EXPIRED', raw: value };
    default:
      return typeof value.e === 'string' ? { type: 'OTHER', eventType: value.e } : null;
  }
}

// ─── state ───────────────────────────────────────────────────────────────────

export interface AccountPositionState {
  symbol: string;
  positionSide: 'BOTH' | 'LONG' | 'SHORT';
  /** Signed amount (one-way: >0 long, <0 short). */
  positionAmt: number;
  entryPrice: number;
  unrealizedPnl: number;
  marginType: 'isolated' | 'cross';
  isolatedWallet: number;
  updatedAtMs: number;
}

export interface OrderUpdateRecord {
  symbol: string;
  clientOrderId: string;
  orderId: string;
  side: 'BUY' | 'SELL';
  orderType: string;
  originalType?: string;
  executionType: string;
  status: string;
  lastFilledQty: number;
  filledQty: number;
  avgPrice: number;
  reduceOnly: boolean;
  closePosition: boolean;
  realizedProfit: number;
  commission: number;
  commissionAsset?: string;
  positionSide: 'BOTH' | 'LONG' | 'SHORT';
  eventTimeMs: number;
  /** Event that reported it. */
  source?: 'ORDER_TRADE_UPDATE' | 'ALGO_UPDATE';
  /** A stop/take-profit (conditional) order, as opposed to a reduce-only market close. */
  conditional?: boolean;
}

/** Signals for supervision: something changed that the loop should look at now. */
export type AccountStateEvent =
  | { kind: 'POSITION_CLOSED'; symbol: string; atMs: number }
  | { kind: 'POSITION_CHANGED'; symbol: string; atMs: number }
  | { kind: 'PROTECTIVE_FILL'; symbol: string; order: OrderUpdateRecord };

export interface AccountSeed {
  observedAtMs: number;
  canTrade?: boolean;
  multiAssetsMargin?: boolean;
  usdt: { walletBalance: number; availableBalance: number; marginBalance?: number };
  positions: Omit<AccountPositionState, 'updatedAtMs'>[];
  leverage?: Record<string, number>;
}

const PROTECTIVE_TYPES = new Set(['STOP_MARKET', 'STOP', 'TAKE_PROFIT_MARKET', 'TAKE_PROFIT']);
/** Algo statuses after which the stop's market order exists (or has filled). */
const ALGO_TRIGGERED = new Set(['TRIGGERED', 'FINISHED']);
const MAX_ORDER_UPDATES = 200;
/** Client ids of the bot's stops (durable `bot_sl_` and legacy bracket `se_sl_`). */
const STOP_CLIENT_ID = /^(?:bot_sl_|se_sl_)/;

const num = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
};

export class AccountState {
  private seededAtMs?: number;
  /** Last REST seed or stream event applied (ms, local clock of observation). */
  private lastSyncAtMs?: number;
  private streamHealthy = false;
  private canTrade?: boolean;
  private multiAssetsMargin?: boolean;
  private usdtWallet = NaN;
  private usdtAvailable = NaN;
  private usdtCrossWallet = NaN;
  private balanceFromStreamAtMs?: number;
  private readonly positions = new Map<string, AccountPositionState>();
  private readonly leverage = new Map<string, number>();
  private readonly orderUpdates: OrderUpdateRecord[] = [];
  private readonly dirtySymbols = new Map<string, number>();
  private readonly triggeredAlgos = new Set<string>();
  private balanceDirtySinceMs?: number;
  private readonly listeners = new Set<(event: AccountStateEvent) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  onEvent(listener: (event: AccountStateEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setStreamHealthy(healthy: boolean): void {
    this.streamHealthy = healthy;
  }

  /** Fresh = seeded, stream connected, and synced within `maxAgeMs`. */
  isFresh(maxAgeMs: number, now = this.now()): boolean {
    return (
      this.streamHealthy &&
      this.seededAtMs !== undefined &&
      this.lastSyncAtMs !== undefined &&
      now - this.lastSyncAtMs <= maxAgeMs
    );
  }

  health() {
    return {
      streamHealthy: this.streamHealthy,
      seededAtMs: this.seededAtMs,
      lastSyncAtMs: this.lastSyncAtMs,
      positions: this.positions.size,
      dirtySymbols: [...this.dirtySymbols.keys()],
    };
  }

  /** REST snapshot (source of truth): replaces balances, positions and flags. */
  seed(seed: AccountSeed): void {
    const at = this.now();
    this.canTrade = seed.canTrade;
    this.multiAssetsMargin = seed.multiAssetsMargin;
    this.usdtWallet = seed.usdt.walletBalance;
    this.usdtAvailable = seed.usdt.availableBalance;
    this.usdtCrossWallet = NaN;
    this.balanceFromStreamAtMs = undefined;
    this.positions.clear();
    for (const position of seed.positions)
      this.positions.set(this.key(position.symbol, position.positionSide), {
        ...position,
        updatedAtMs: seed.observedAtMs,
      });
    for (const [symbol, value] of Object.entries(seed.leverage ?? {}))
      if (value > 0) this.leverage.set(symbol, value);
    // A REST read started before a mutation does not prove the mutation's effect.
    for (const [symbol, since] of this.dirtySymbols)
      if (seed.observedAtMs >= since) this.dirtySymbols.delete(symbol);
    if (this.balanceDirtySinceMs !== undefined && seed.observedAtMs >= this.balanceDirtySinceMs)
      this.balanceDirtySinceMs = undefined;
    this.seededAtMs = at;
    this.lastSyncAtMs = at;
  }

  /** An order was sent on `symbol`: its position/balance are unknown until the stream reports. */
  markDirty(symbol: string, sinceMs = this.now()): void {
    this.dirtySymbols.set(symbol, sinceMs);
    this.balanceDirtySinceMs = Math.min(this.balanceDirtySinceMs ?? sinceMs, sinceMs);
  }

  apply(event: UserDataEvent): void {
    if (event.type === 'ACCOUNT_UPDATE') this.applyAccountUpdate(event.raw);
    else if (event.type === 'ORDER_TRADE_UPDATE') this.applyOrderUpdate(event.raw);
    else if (event.type === 'ACCOUNT_CONFIG_UPDATE') this.applyConfigUpdate(event.raw);
    else if (event.type === 'ALGO_UPDATE') this.applyAlgoUpdate(event.raw);
  }

  /** USDT balances, or undefined when not known from the stream right now. */
  usdt(): USDTAccountSnapshot | undefined {
    if (this.balanceDirtySinceMs !== undefined) return undefined;
    if (!Number.isFinite(this.usdtWallet)) return undefined;
    // ACCOUNT_UPDATE carries wallet and cross-wallet balances, not availableBalance.
    // With isolated-only positions and no resting entry orders the cross wallet is the
    // available balance; never report more than the last REST-confirmed value allows.
    const available =
      this.balanceFromStreamAtMs !== undefined && Number.isFinite(this.usdtCrossWallet)
        ? this.usdtCrossWallet
        : this.usdtAvailable;
    if (!Number.isFinite(available)) return undefined;
    const unrealizedPnlTotal = [...this.positions.values()].reduce(
      (total, p) => total + (Number.isFinite(p.unrealizedPnl) ? p.unrealizedPnl : 0),
      0,
    );
    return {
      walletBalance: this.usdtWallet,
      availableBalance: available,
      unrealizedPnlTotal,
      equityTotal: this.usdtWallet + unrealizedPnlTotal,
    };
  }

  /**
   * Position for (symbol, side): a PositionInfo, null when flat, or undefined when
   * the stream cannot answer (dirty after a mutation, unknown symbol).
   */
  position(symbol: string, side: 'LONG' | 'SHORT'): PositionInfo | null | undefined {
    if (this.dirtySymbols.has(symbol)) return undefined;
    const rows = [...this.positions.values()].filter((p) => p.symbol === symbol);
    if (!rows.length) return undefined;
    const row = rows.find((p) =>
      p.positionSide === 'BOTH'
        ? side === 'LONG'
          ? p.positionAmt > 0
          : p.positionAmt < 0
        : p.positionSide === side && p.positionAmt !== 0,
    );
    if (!row) return null;
    const leverage = this.leverage.get(symbol);
    return {
      sideMode: row.positionSide,
      qtyAbs: Math.abs(row.positionAmt),
      entryPrice: row.entryPrice,
      leverage: leverage ?? NaN,
      isolatedMargin: row.marginType === 'isolated' ? row.isolatedWallet : undefined,
      unrealizedPnl: row.unrealizedPnl,
    };
  }

  /** True/false when known; undefined when the stream cannot answer. */
  hasPosition(symbol: string): boolean | undefined {
    if (this.dirtySymbols.has(symbol)) return undefined;
    const rows = [...this.positions.values()].filter((p) => p.symbol === symbol);
    if (!rows.length) return undefined;
    return rows.some((p) => p.positionAmt !== 0);
  }

  /** Synthetic GET /fapi/v2/account view used by the entry risk evidence. */
  accountView(symbol: string):
    | {
        canTrade?: boolean;
        multiAssetsMargin?: boolean;
        positions: {
          symbol: string;
          positionAmt: string;
          positionSide: string;
          isolated: boolean;
          leverage: string;
        }[];
        assets: {
          asset: string;
          walletBalance: string;
          availableBalance: string;
          marginBalance: string;
        }[];
      }
    | undefined {
    const usdt = this.usdt();
    if (!usdt || this.dirtySymbols.has(symbol)) return undefined;
    const rows = [...this.positions.values()].filter((p) => p.symbol === symbol);
    if (!rows.length) return undefined;
    const leverage = this.leverage.get(symbol);
    return {
      canTrade: this.canTrade,
      multiAssetsMargin: this.multiAssetsMargin,
      positions: rows.map((p) => ({
        symbol: p.symbol,
        positionAmt: String(p.positionAmt),
        positionSide: p.positionSide,
        isolated: p.marginType === 'isolated',
        leverage: leverage !== undefined ? String(leverage) : '',
      })),
      assets: [
        {
          asset: 'USDT',
          walletBalance: String(usdt.walletBalance),
          availableBalance: String(usdt.availableBalance),
          marginBalance: String(usdt.equityTotal),
        },
      ],
    };
  }

  recentOrderUpdates(symbol?: string): OrderUpdateRecord[] {
    return this.orderUpdates.filter((u) => !symbol || u.symbol === symbol);
  }

  leverageOf(symbol: string): number | undefined {
    return this.leverage.get(symbol);
  }

  /**
   * Leverage confirmed by the REST mutation response. The matching
   * ACCOUNT_CONFIG_UPDATE can arrive after the entry reads this view (testnet 2026-12,
   * F5): without this the first entry after a leverage change saw the old leverage.
   */
  confirmLeverage(symbol: string, leverage: number): void {
    if (Number.isFinite(leverage) && leverage > 0) this.leverage.set(symbol, leverage);
  }

  /** Margin type confirmed by the REST mutation (no stream event reports it). */
  confirmMarginType(symbol: string, marginType: 'isolated' | 'cross'): void {
    for (const [key, row] of this.positions)
      if (row.symbol === symbol) this.positions.set(key, { ...row, marginType });
  }

  private applyAccountUpdate(raw: RawAccountUpdate): void {
    const eventTime = raw.E;
    for (const balance of raw.a.B ?? []) {
      if (balance.a !== 'USDT') continue;
      this.usdtWallet = num(balance.wb);
      this.usdtCrossWallet = num(balance.cw);
      this.balanceFromStreamAtMs = eventTime;
    }
    if (this.balanceDirtySinceMs !== undefined && eventTime >= this.balanceDirtySinceMs)
      this.balanceDirtySinceMs = undefined;
    const signals: AccountStateEvent[] = [];
    for (const p of raw.a.P ?? []) {
      const key = this.key(p.s, p.ps);
      const previous = this.positions.get(key);
      const next: AccountPositionState = {
        symbol: p.s,
        positionSide: p.ps,
        positionAmt: num(p.pa),
        entryPrice: num(p.ep),
        unrealizedPnl: num(p.up),
        marginType: p.mt,
        isolatedWallet: num(p.iw),
        updatedAtMs: eventTime,
      };
      this.positions.set(key, next);
      const since = this.dirtySymbols.get(p.s);
      if (since !== undefined && eventTime >= since) this.dirtySymbols.delete(p.s);
      if (previous && previous.positionAmt !== 0 && next.positionAmt === 0)
        signals.push({ kind: 'POSITION_CLOSED', symbol: p.s, atMs: eventTime });
      else if (!previous || previous.positionAmt !== next.positionAmt)
        signals.push({ kind: 'POSITION_CHANGED', symbol: p.s, atMs: eventTime });
    }
    this.touch();
    for (const signal of signals) this.emit(signal);
  }

  private applyOrderUpdate(raw: RawOrderTradeUpdate): void {
    const o = raw.o;
    const record: OrderUpdateRecord = {
      symbol: o.s,
      clientOrderId: o.c,
      orderId: String(o.i),
      side: o.S,
      orderType: o.o,
      originalType: o.ot,
      executionType: o.x,
      status: o.X,
      lastFilledQty: num(o.l),
      filledQty: num(o.z),
      avgPrice: num(o.ap),
      reduceOnly: o.R === true,
      closePosition: o.cp === true,
      realizedProfit: num(o.rp ?? 0),
      commission: num(o.n ?? 0),
      commissionAsset: o.N,
      positionSide: o.ps,
      eventTimeMs: raw.E,
      source: 'ORDER_TRADE_UPDATE',
      // The triggered algo stop's MARKET order carries o/ot = MARKET and the stop's own
      // client id (testnet 2026-12-17): its identity marks it conditional, not only cp.
      conditional:
        PROTECTIVE_TYPES.has(o.ot ?? '') ||
        PROTECTIVE_TYPES.has(o.o) ||
        o.cp === true ||
        STOP_CLIENT_ID.test(String(o.c ?? '')),
    };
    this.orderUpdates.push(record);
    if (this.orderUpdates.length > MAX_ORDER_UPDATES) this.orderUpdates.shift();
    this.touch();
    const filled = record.executionType === 'TRADE' && record.lastFilledQty > 0;
    const protective =
      record.reduceOnly ||
      record.closePosition ||
      PROTECTIVE_TYPES.has(record.originalType ?? '') ||
      PROTECTIVE_TYPES.has(record.orderType);
    if (filled && protective) {
      // The position changes with this fill; the following ACCOUNT_UPDATE confirms it.
      this.dirtySymbols.set(record.symbol, raw.E);
      this.emit({ kind: 'PROTECTIVE_FILL', symbol: record.symbol, order: record });
    }
  }

  /**
   * A protective algo stop that triggered moves the position now: mark the symbol dirty
   * (reads go to REST until the stream reports the fill) and wake supervision at once,
   * without waiting for the ACCOUNT_UPDATE fallback. One signal per algo id.
   */
  private applyAlgoUpdate(raw: RawAlgoUpdate): void {
    const o = raw.o;
    const status = String(o.X ?? '');
    const record: OrderUpdateRecord = {
      symbol: o.s,
      clientOrderId: String(o.caid ?? ''),
      orderId: String(o.ai ?? o.aid ?? ''),
      side: o.S === 'BUY' ? 'BUY' : 'SELL',
      orderType: String(o.o ?? ''),
      originalType: String(o.o ?? ''),
      executionType: `ALGO_${status}`,
      status,
      lastFilledQty: num(o.aq ?? 0),
      filledQty: num(o.aq ?? 0),
      avgPrice: num(o.ap ?? 0),
      reduceOnly: o.R === true,
      closePosition: o.cp === true,
      realizedProfit: 0,
      commission: 0,
      positionSide: o.ps ?? 'BOTH',
      eventTimeMs: raw.E,
      source: 'ALGO_UPDATE',
      conditional: true,
    };
    this.orderUpdates.push(record);
    if (this.orderUpdates.length > MAX_ORDER_UPDATES) this.orderUpdates.shift();
    this.touch();
    if (!ALGO_TRIGGERED.has(status)) return;
    const id = String(o.aid ?? o.caid ?? '');
    if (id && this.triggeredAlgos.has(id)) return;
    if (id) {
      this.triggeredAlgos.add(id);
      if (this.triggeredAlgos.size > MAX_ORDER_UPDATES)
        this.triggeredAlgos.delete(this.triggeredAlgos.values().next().value!);
    }
    this.dirtySymbols.set(record.symbol, raw.E);
    this.emit({ kind: 'PROTECTIVE_FILL', symbol: record.symbol, order: record });
  }

  private applyConfigUpdate(raw: RawAccountConfigUpdate): void {
    if (raw.ac && typeof raw.ac.s === 'string' && Number(raw.ac.l) > 0)
      this.leverage.set(raw.ac.s, Number(raw.ac.l));
    this.touch();
  }

  private touch(): void {
    if (this.seededAtMs !== undefined) this.lastSyncAtMs = this.now();
  }

  private emit(event: AccountStateEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* listeners must not break stream processing */
      }
    }
  }

  private key(symbol: string, side: string): string {
    return `${symbol}|${side}`;
  }
}
