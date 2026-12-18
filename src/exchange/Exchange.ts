/**
 * Exchange capability ports: what the rest of the code may ask the exchange for.
 *
 * `Exchange` is the composite the runtime gets (session, account summary, public
 * historical data). Real orders go only through the narrow `PortfolioTradingPort`
 * (trend-ensemble live book), which the Binance adapter implements as well.
 */
import type { HistoricalMarketDataPort } from '../market-data/MarketData';

export interface USDTAccountSnapshot {
  walletBalance?: number;
  availableBalance?: number;
  unrealizedPnlTotal?: number;
  equityTotal?: number;
}

/** A non-flat position of the account (one-way: signed quantity; hedge: one row per side). */
export interface OpenPositionSummary {
  symbol: string;
  /** Signed base quantity (LONG > 0, SHORT < 0). */
  quantity: number;
  positionSide: 'BOTH' | 'LONG' | 'SHORT';
}

/** Read-only account summary (startup notice, Telegram /account). */
export interface ExchangeAccountReadPort {
  getUSDTBalance(): Promise<number>;
  getUSDTAccountSnapshot?(): Promise<USDTAccountSnapshot>;
  /** Every open position of the account (any symbol). */
  readOpenPositions?(): Promise<OpenPositionSummary[]>;
}

export interface ExchangeSessionPort {
  /** Server clock (every signed request depends on it). */
  startSession?(): Promise<void>;
  stopSession?(): Promise<void>;
}

export interface Exchange
  extends HistoricalMarketDataPort,
    ExchangeAccountReadPort,
    ExchangeSessionPort {}

// ─── Portfolio trading (trend-ensemble live book) ───────────────────────────
//
// A narrow, venue-neutral port for a daily portfolio rebalancer: one-way positions read
// as signed quantities, single-attempt orders identified by clientOrderId (never resent
// by the adapter), exact lookups, and reduce-only emergency stops. Nothing here infers a
// fill: the caller reconciles ambiguous sends by clientOrderId.

/** MARKET_LOT_SIZE / MIN_NOTIONAL / PRICE_FILTER of a symbol, as numbers and exact strings. */
export interface PortfolioSymbolRules {
  symbol: string;
  /** Step of MARKET orders (MARKET_LOT_SIZE, else LOT_SIZE). */
  stepSize: string;
  minQty: number;
  /** Maximum quantity of one MARKET order. */
  maxQty: number;
  /** LOT_SIZE step and max for LIMIT orders. */
  limitStepSize: string;
  limitMaxQty: number;
  minNotional: number;
  tickSize: string;
}

export interface PortfolioPosition {
  symbol: string;
  /** Signed base quantity (LONG > 0, SHORT < 0, flat = 0). */
  quantity: number;
  entryPrice: number;
  markPrice: number;
  /** Null when flat or not reported. */
  liquidationPrice: number | null;
  leverage: number;
  marginType: 'isolated' | 'cross';
  unrealizedPnl: number;
}

export interface PortfolioAccountSnapshot {
  observedAtMs: number;
  /** ONE_WAY is required: the book reasons in signed net quantities. */
  positionMode: 'ONE_WAY' | 'HEDGE';
  walletBalance: number;
  availableBalance: number;
  /** Wallet + unrealized PnL (USDT margin balance). */
  equity: number;
  /** One row per requested symbol (flat symbols have quantity 0). */
  positions: PortfolioPosition[];
}

export type PortfolioOrderSide = 'BUY' | 'SELL';
export type PortfolioOrderStatus =
  | 'NEW'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCELED'
  | 'EXPIRED'
  | 'REJECTED';

export interface PortfolioOrderRequest {
  symbol: string;
  side: PortfolioOrderSide;
  /** Already rounded to the step (sent as an exact decimal string by the adapter). */
  quantity: number;
  reduceOnly: boolean;
  type: 'MARKET' | 'LIMIT_IOC';
  /** LIMIT_IOC only. */
  price?: number;
  clientOrderId: string;
}

export interface PortfolioOrderResult {
  clientOrderId: string;
  orderId: string;
  symbol: string;
  side: PortfolioOrderSide;
  status: PortfolioOrderStatus;
  origQty: number;
  executedQty: number;
  /** 0 when nothing filled or the venue omitted it and it could not be derived. */
  avgPrice: number;
  reduceOnly: boolean;
  updateTimeMs: number;
}

/** Reduce-only STOP_MARKET on the mark price (one-way mode). */
export interface PortfolioStopRequest {
  symbol: string;
  /** Order side: SELL protects a long, BUY a short. */
  side: PortfolioOrderSide;
  quantity: number;
  triggerPrice: number;
  clientOrderId: string;
}

export interface PortfolioStopState {
  symbol: string;
  clientOrderId: string;
  algoId: string;
  side: PortfolioOrderSide;
  quantity: number;
  triggerPrice: number;
  /** NEW = working; TRIGGERED/FINISHED = fired; CANCELED/EXPIRED = gone without firing. */
  status: 'NEW' | 'TRIGGERED' | 'FINISHED' | 'CANCELED' | 'EXPIRED';
}

export interface PortfolioTradingPort {
  getServerTime(): Promise<number>;
  /** Fresh REST view (never the cached stream) of the account and the given symbols. */
  readPortfolioAccount(symbols: readonly string[]): Promise<PortfolioAccountSnapshot>;
  readPortfolioSymbolRules(symbol: string): Promise<PortfolioSymbolRules>;
  /** Best bid/ask (mid for LIMIT_IOC pricing and pre-trade notionals). */
  readBookTop(symbol: string): Promise<{ bid: number; ask: number }>;
  setLeverage(symbol: string, leverage: number): Promise<void>;
  ensureMarginType(symbol: string, marginType?: 'ISOLATED' | 'CROSSED'): Promise<void>;
  /** One transport attempt. Throws on rejection or an unknown outcome (caller reconciles). */
  submitPortfolioOrderOnce(request: PortfolioOrderRequest): Promise<PortfolioOrderResult>;
  /** Exact lookup by clientOrderId. Null only when Binance answers "unknown order" (-2013). */
  readPortfolioOrder(symbol: string, clientOrderId: string): Promise<PortfolioOrderResult | null>;
  /** One transport attempt of a conditional (algo) reduce-only stop. */
  placePortfolioStopOnce(request: PortfolioStopRequest): Promise<PortfolioStopState>;
  /** Working algo stops of the symbol whose clientAlgoId starts with `prefix`. */
  listPortfolioStops(symbol: string, prefix: string): Promise<PortfolioStopState[]>;
  /** Exact lookup by clientAlgoId; null when unknown. */
  readPortfolioStop(symbol: string, clientOrderId: string): Promise<PortfolioStopState | null>;
  cancelPortfolioStop(symbol: string, algoId: string): Promise<void>;
}

/**
 * The venue's definitive "this order does not exist" answer to an exact lookup
 * (Binance HTTP 400 `-2013 Order does not exist`, for normal and algo orders alike).
 * Lookups that document "null when unknown" map it to null; callers that may receive
 * the raw error (a defensive port or a faithful simulator) treat it the same way.
 * Anything else (timeouts, 5xx, rate limits) is transient: it must never be read as absence.
 */
export function isUnknownOrderError(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    response?: { data?: { code?: unknown } };
    body?: { code?: unknown };
  } | null;
  return [candidate?.code, candidate?.response?.data?.code, candidate?.body?.code]
    .map((code) => Number(code))
    .some((code) => code === -2013);
}

/** Resolves an exact lookup, mapping the venue's "order does not exist" to null. */
export async function nullIfUnknownOrder<T>(lookup: Promise<T>): Promise<T | null> {
  try {
    return await lookup;
  } catch (error) {
    if (isUnknownOrderError(error)) return null;
    throw error;
  }
}

export function isPortfolioTradingPort(value: unknown): value is PortfolioTradingPort {
  const port = value as Partial<PortfolioTradingPort> | null;
  return (
    typeof port?.readPortfolioAccount === 'function' &&
    typeof port.readPortfolioSymbolRules === 'function' &&
    typeof port.readBookTop === 'function' &&
    typeof port.submitPortfolioOrderOnce === 'function' &&
    typeof port.readPortfolioOrder === 'function' &&
    typeof port.placePortfolioStopOnce === 'function' &&
    typeof port.listPortfolioStops === 'function' &&
    typeof port.readPortfolioStop === 'function' &&
    typeof port.cancelPortfolioStop === 'function' &&
    typeof port.setLeverage === 'function' &&
    typeof port.ensureMarginType === 'function'
  );
}

export type {
  FundingRateEvent,
  HistoricalKline,
  HistoricalMarketDataPort,
} from '../market-data/MarketData';
