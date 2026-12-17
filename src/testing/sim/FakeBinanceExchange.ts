/**
 * In-memory Binance USDT-M futures simulator implementing the `Exchange` port.
 *
 * Test-only. It models just enough of the venue for end-to-end lifecycle tests of the
 * real composition (bootstrap wiring, durable journals, supervision, settlement):
 *
 * - one-way (BOTH) isolated positions with weighted entry price, realized PnL, taker
 *   fees and funding ticks, all reflected in the USDT wallet;
 * - a mark price per symbol driven by the test (`setMarkPrice` / `playPath`) and a
 *   one-level book around it (`spreadTicks`, `depthQty`);
 * - MARKET orders (entries and reduce-only closes) with RESULT responses, partial fills
 *   (`EXPIRED` with executedQty > 0) and zero-fill `EXPIRED`;
 * - conditional algo STOP_MARKET orders (closePosition or reduce-only quantity) that
 *   trigger on the mark price, with the venue's -2021 "would immediately trigger" check;
 * - exact identity lookups by clientOrderId/orderId: an order the venue does not know
 *   (never placed, refused with -2021, or not yet visible) answers like Binance does,
 *   HTTP 400 `-2013 Order does not exist.` (thrown), never a silent null; an order that
 *   exists but does not match the expected identity/status is null (no positive evidence);
 * - fault injection per method (`inject`): timeouts that did or did not execute,
 *   coded errors (-2021, -1021, -1003/429, 418), EXPIRED entries, hidden stops;
 * - user-data events (`onAccountEvent`) for protective fills and closed positions;
 * - a per-method call counter (`calls`) to assert REST budgets.
 *
 * It deliberately does not model the market-data streams: the e2e harness feeds the
 * strategy runtime's book/exit snapshots from `book()` / `mark()`.
 */
import type {
  CancelTarget,
  EntryRecoveryExpectation,
  Exchange,
  IdentifiedCloseEvidence,
  IdentifiedCloseRequest,
  IdentifiedStopRequest,
  MarketOpenReceipt,
  MicroBurstEntryRiskEvidence,
  PortfolioAccountSnapshot,
  PortfolioOrderRequest,
  PortfolioOrderResult,
  PortfolioStopRequest,
  PortfolioStopState,
  PortfolioSymbolRules,
  PortfolioTradingPort,
  PositionInfo,
  RecoverableEntryPosition,
  StopOrderReceipt,
  StopOrderState,
  SymbolFilters,
  TradeFill,
  USDTAccountSnapshot,
} from '../../exchange/Exchange';
import type { BasisSnapshot, FundingSnapshot } from '../../market-data/MarketData';
import type { Candle, Side } from '../../shared/types';
import type {
  MicroBurstEconomicIdentity,
  MicroBurstSettlementEvidence,
  MicroBurstSettlementIdentity,
} from '../../strategies/micro-burst/domain/MicroBurstSettlement';
import type { MicroFlatObservation } from '../../strategies/micro-burst/domain/MicroHistoricalClose';
import type { OrderBookSnapshot } from '../../strategies/micro-burst/domain/MicroBurstTypes';

type OrderSide = 'BUY' | 'SELL';

export interface SimTrade {
  id: number;
  orderId: string;
  symbol: string;
  side: OrderSide;
  qty: number;
  price: number;
  realizedPnl: number;
  commission: number;
  time: number;
}

export interface SimOrder {
  orderId: string;
  clientOrderId?: string;
  symbol: string;
  side: OrderSide;
  type: 'MARKET' | 'LIMIT';
  reduceOnly: boolean;
  origQty: number;
  executedQty: number;
  avgPrice: number;
  status: 'NEW' | 'PARTIALLY_FILLED' | 'FILLED' | 'EXPIRED' | 'CANCELED';
  time: number;
  updateTime: number;
}

export interface SimAlgoOrder {
  algoId: string;
  clientAlgoId: string;
  symbol: string;
  side: OrderSide;
  positionSide: 'BOTH';
  triggerPrice: number;
  closePosition: boolean;
  quantity?: number;
  status: 'NEW' | 'CANCELED' | 'EXPIRED' | 'FINISHED';
  /**
   * Every status the algo order went through, as the venue reports it on ALGO_UPDATE:
   * NEW → TRIGGERING → TRIGGERED → FINISHED when it fires, or NEW → EXPIRED when its
   * position was closed another way (closePosition), or NEW → CANCELED.
   */
  statusHistory: string[];
  actualOrderId?: string;
  createdAt: number;
  /** Lookups that still miss the order (a stop accepted but not yet visible). */
  hiddenReads: number;
}

interface SimPosition {
  /** Signed base quantity (LONG > 0). */
  amt: number;
  entryPrice: number;
  updateTime: number;
}

interface SimIncome {
  tranId: number;
  symbol: string;
  amount: number;
  time: number;
}

/** A scripted failure for the next call(s) of one port method. */
export type SimFault =
  /** Transport timeout; `executed` decides whether the venue applied the request. */
  | { type: 'timeout'; executed: boolean }
  /** Coded venue error (e.g. -2021, -1021, -1003 with status 429, 418). Nothing executes. */
  | { type: 'error'; code: number; status?: number; message?: string }
  /** marketOpen: terminal EXPIRED RESULT without any fill. */
  | { type: 'expired' }
  /** marketOpen: only `ratio` of the quantity fills; the rest expires. */
  | { type: 'partial'; ratio: number }
  /** sendStopCloseOnce: accepted, but exact lookups miss it for `reads` calls. */
  | { type: 'hidden'; reads: number }
  /** marketOpen: the process dies in flight; the call never returns (`executed` applies). */
  | { type: 'hang'; executed: boolean }
  /**
   * readStopCloseByClientOrderId: the response arrives `ms` later (simulated clock); the
   * venue state is read when the response is built.
   */
  | { type: 'latency'; ms: number }
  /** No fault for this call (lets a queued fault hit a later call). */
  | { type: 'none' };

export interface SimSymbolConfig {
  price: number;
  filters?: Partial<SymbolFilters>;
  /** Portfolio port (trend live): MARKET_LOT_SIZE minQty / maxQty. */
  minQty?: number;
  maxQty?: number;
}

export interface FakeBinanceExchangeOptions {
  symbols: Record<string, SimSymbolConfig>;
  walletUsdt?: number;
  takerFeeRate?: number;
  liquidationFeeRate?: number;
  /** Half-spread in ticks: entries buy at mark + spread, sell at mark - spread. */
  spreadTicks?: number;
  /** Visible quantity at the single book level on each side. */
  depthQty?: number;
  now?: () => number;
  /**
   * Exchange clock minus local clock (ms). Testnet hosts measured +50…+200 ms: server
   * timestamps (getServerTime, risk evidence) are then ahead of the local `Date.now()`.
   */
  serverClockOffsetMs?: number;
  /**
   * Fresh REST position reads (`readFreshActivePosition`, positionRisk) report the entry
   * price with a different rounding than the stream-backed view (`readActivePosition`,
   * ACCOUNT_UPDATE `ep`): testnet saw `1467.04926776` vs `1467.049267759`.
   */
  restEntryPriceRoundingDelta?: number;
  /** Account position mode reported to the portfolio port (default one-way). */
  hedgeMode?: boolean;
  /**
   * Testnet RESULT responses carry neither `avgPrice` nor `cumQuote`; when the adapter's
   * derivation is inconclusive the entry receipt reports `avgPrice: 0` and the bot must
   * take the identified lookup path for the fill price.
   */
  resultWithoutAvgPrice?: boolean;
}

export type SimAccountEvent = { kind: 'PROTECTIVE_FILL' | 'POSITION_CLOSED'; symbol: string };

const DEFAULT_FILTERS: SymbolFilters = {
  tickSize: 0.01,
  stepSize: 0.001,
  pricePrecision: 2,
  qtyPrecision: 3,
  minNotional: 5,
  notionalCap: 50_000,
};

export class SimExchangeError extends Error {
  constructor(
    message: string,
    readonly code: number | string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SimExchangeError';
  }
}

/** Binance's answer to an exact lookup of an order it does not know (HTTP 400). */
export function simUnknownOrder(): SimExchangeError {
  return new SimExchangeError('Order does not exist.', -2013, 400);
}

export type SimMethod = (keyof Exchange | keyof PortfolioTradingPort) & string;

export class FakeBinanceExchange implements Exchange, PortfolioTradingPort {
  readonly calls: Record<string, number> = {};
  readonly trades: SimTrade[] = [];
  readonly orders = new Map<string, SimOrder>();
  readonly algoOrders = new Map<string, SimAlgoOrder>();
  readonly accountEvents: SimAccountEvent[] = [];
  private readonly marks = new Map<string, number>();
  private readonly filters = new Map<string, SymbolFilters>();
  private readonly positions = new Map<string, SimPosition>();
  private readonly leverage = new Map<string, number>();
  private readonly income: SimIncome[] = [];
  private readonly faults = new Map<string, SimFault[]>();
  private readonly listeners = new Set<(event: SimAccountEvent) => void>();
  private sequence = 1_000;
  private walletUsdt: number;
  private readonly now: () => number;
  private readonly takerFeeRate: number;
  private readonly liquidationFeeRate: number;
  private readonly spreadTicks: number;
  private readonly depthQty: number;
  private readonly serverClockOffsetMs: number;
  private readonly resultWithoutAvgPrice: boolean;
  private readonly restEntryPriceRoundingDelta: number;
  private readonly hedgeMode: boolean;
  private readonly lotLimits = new Map<string, { minQty: number; maxQty: number }>();
  private readonly marginTypes = new Map<string, 'isolated' | 'cross'>();

  constructor(options: FakeBinanceExchangeOptions) {
    this.now = options.now ?? (() => Date.now());
    this.walletUsdt = options.walletUsdt ?? 1_000;
    this.takerFeeRate = options.takerFeeRate ?? 0.0005;
    this.liquidationFeeRate = options.liquidationFeeRate ?? 0.005;
    this.spreadTicks = options.spreadTicks ?? 0;
    this.depthQty = options.depthQty ?? 1_000;
    this.serverClockOffsetMs = options.serverClockOffsetMs ?? 0;
    this.restEntryPriceRoundingDelta = options.restEntryPriceRoundingDelta ?? 0;
    this.hedgeMode = options.hedgeMode ?? false;
    this.resultWithoutAvgPrice = options.resultWithoutAvgPrice ?? false;
    for (const [symbol, config] of Object.entries(options.symbols)) {
      this.marks.set(symbol, config.price);
      this.filters.set(symbol, { ...DEFAULT_FILTERS, ...config.filters });
      this.leverage.set(symbol, 20);
      const step = this.filters.get(symbol)!.stepSize;
      this.lotLimits.set(symbol, {
        minQty: config.minQty ?? step,
        maxQty: config.maxQty ?? 1_000_000,
      });
    }
  }

  // ── scripting ──────────────────────────────────────────────────────────────

  /** Queue `fault` for the next `times` calls of `method`. */
  inject(method: SimMethod, fault: SimFault, times = 1): void {
    const queue = this.faults.get(method) ?? [];
    for (let i = 0; i < times; i += 1) queue.push(fault);
    this.faults.set(method, queue);
  }

  /** Moves the mark price and triggers every working stop it crosses. */
  setMarkPrice(symbol: string, price: number): void {
    if (!(Number.isFinite(price) && price > 0)) throw new Error('SIM_PRICE_INVALID');
    this.marks.set(symbol, price);
    for (const stop of [...this.algoOrders.values()]) {
      if (stop.symbol !== symbol || stop.status !== 'NEW') continue;
      const crossed =
        stop.side === 'SELL' ? price <= stop.triggerPrice : price >= stop.triggerPrice;
      if (crossed) this.triggerStop(stop);
    }
  }

  /** Applies a scripted path; `onStep` runs after each price (advance clocks, supervise...). */
  async playPath(
    symbol: string,
    prices: readonly number[],
    onStep?: (price: number, index: number) => Promise<void> | void,
  ): Promise<void> {
    for (const [index, price] of prices.entries()) {
      this.setMarkPrice(symbol, price);
      await onStep?.(price, index);
    }
  }

  /** Funding settlement: longs pay a positive rate, shorts receive it. */
  fundingTick(symbol: string, rate: number): number {
    const position = this.positions.get(symbol);
    if (!position || position.amt === 0) return 0;
    const amount = round8(-position.amt * this.mark(symbol) * rate);
    this.walletUsdt = round8(this.walletUsdt + amount);
    this.income.push({ tranId: this.nextId(), symbol, amount, time: this.now() });
    return amount;
  }

  /** Opens a position directly (manual/external trade outside the bot). */
  openExternalPosition(symbol: string, side: Side, quantity: number): string {
    return this.executeMarket(symbol, side === 'LONG' ? 'BUY' : 'SELL', quantity, false).orderId;
  }

  /**
   * Operator closes the position by hand (reduce-only market order without a bot
   * clientOrderId) and, optionally, cancels every working stop: what the testnet
   * `flat.js --close` helper and the Binance UI do.
   */
  closeExternally(symbol: string, options: { cancelStops?: boolean } = {}): string | null {
    const position = this.positions.get(symbol);
    if (!position || position.amt === 0) return null;
    const order = this.executeMarket(
      symbol,
      position.amt > 0 ? 'SELL' : 'BUY',
      Math.abs(position.amt),
      true,
    );
    if (options.cancelStops)
      for (const stop of this.workingStops(symbol)) this.setAlgoStatus(stop, 'CANCELED');
    this.emitIfFlat(symbol);
    return order.orderId;
  }

  mark(symbol: string): number {
    const price = this.marks.get(symbol);
    if (price === undefined) throw new SimExchangeError(`Invalid symbol ${symbol}`, -1121);
    return price;
  }

  book(symbol: string): OrderBookSnapshot {
    const { bid, ask } = this.quote(symbol);
    return {
      status: 'HEALTHY',
      observedAtMs: this.now(),
      askDepth: [{ price: ask, qty: this.depthQty }],
      bidDepth: [{ price: bid, qty: this.depthQty }],
    };
  }

  position(symbol: string): PositionInfo | null {
    const position = this.positions.get(symbol);
    if (!position || position.amt === 0) return null;
    const leverage = this.leverage.get(symbol) ?? 20;
    const qtyAbs = Math.abs(position.amt);
    return {
      sideMode: 'BOTH',
      qtyAbs,
      entryPrice: position.entryPrice,
      leverage,
      isolatedMargin: round8((qtyAbs * position.entryPrice) / leverage),
      unrealizedPnl: this.unrealized(symbol),
    };
  }

  wallet(): number {
    return this.walletUsdt;
  }

  /** Signed position quantity (LONG > 0, flat = 0). */
  positionAmt(symbol: string): number {
    return this.positions.get(symbol)?.amt ?? 0;
  }

  workingStops(symbol: string): SimAlgoOrder[] {
    return [...this.algoOrders.values()].filter((o) => o.symbol === symbol && o.status === 'NEW');
  }

  resetCalls(): void {
    for (const key of Object.keys(this.calls)) delete this.calls[key];
  }

  // ── session / user-data stream ─────────────────────────────────────────────

  async startSession(): Promise<void> {
    this.count('startSession');
  }

  async stopSession(): Promise<void> {
    this.count('stopSession');
  }

  onAccountEvent(listener: (event: { kind: string; symbol: string }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ── market data (inert: the harness feeds strategy snapshots) ──────────────

  exchangeNow(): number {
    return this.serverNow();
  }

  async getServerTime(): Promise<number> {
    this.count('getServerTime');
    return this.serverNow();
  }

  async getCandles(): Promise<Candle[]> {
    return [];
  }

  async getLastCandle(): Promise<Candle | null> {
    return null;
  }

  subscribeToCandles(): () => void {
    return () => {};
  }

  async getMarkPrice(symbol: string): Promise<number> {
    this.before('getMarkPrice');
    return this.mark(symbol);
  }

  async getFundingRate(): Promise<FundingSnapshot> {
    return { rate: 0 };
  }

  async getBasisSnapshot(symbol: string): Promise<BasisSnapshot> {
    const mark = this.mark(symbol);
    return { markPrice: mark, indexPrice: mark, basisPct: 0 };
  }

  // ── account reads ──────────────────────────────────────────────────────────

  async getUSDTBalance(): Promise<number> {
    this.before('getUSDTBalance');
    return this.walletUsdt;
  }

  async getUSDTAccountSnapshot(): Promise<USDTAccountSnapshot> {
    this.before('getUSDTAccountSnapshot');
    const unrealized = [...this.positions.keys()].reduce((sum, s) => sum + this.unrealized(s), 0);
    const margin = [...this.positions.keys()].reduce(
      (sum, s) => sum + (this.position(s)?.isolatedMargin ?? 0),
      0,
    );
    return {
      walletBalance: this.walletUsdt,
      availableBalance: round8(this.walletUsdt - margin),
      unrealizedPnlTotal: round8(unrealized),
      equityTotal: round8(this.walletUsdt + unrealized),
    };
  }

  async getSymbolFilters(symbol: string): Promise<SymbolFilters> {
    this.before('getSymbolFilters');
    const filters = this.filters.get(symbol);
    if (!filters) throw new SimExchangeError(`Invalid symbol ${symbol}`, -1121);
    return { ...filters };
  }

  async hasOpenPosition(symbol: string, side: 'LONG' | 'SHORT' | 'ANY'): Promise<boolean> {
    this.before('hasOpenPosition');
    const position = this.positions.get(symbol);
    if (!position || position.amt === 0) return false;
    return side === 'ANY' || (side === 'LONG' ? position.amt > 0 : position.amt < 0);
  }

  async readActivePosition(symbol: string, sideHint: Side): Promise<PositionInfo | null> {
    this.before('readActivePosition');
    return this.sidePosition(symbol, sideHint);
  }

  async readFreshActivePosition(symbol: string, sideHint: Side): Promise<PositionInfo | null> {
    this.before('readFreshActivePosition');
    const position = this.sidePosition(symbol, sideHint);
    return position && this.restEntryPriceRoundingDelta
      ? { ...position, entryPrice: position.entryPrice + this.restEntryPriceRoundingDelta }
      : position;
  }

  async readLiquidationPrice(symbol: string, side: Side): Promise<number | null> {
    this.before('readLiquidationPrice');
    const position = this.sidePosition(symbol, side);
    if (!position) return null;
    const move = position.entryPrice / position.leverage;
    return side === 'LONG' ? position.entryPrice - move : position.entryPrice + move;
  }

  async getRecentFills(symbol: string, startTime = 0, limit = 100): Promise<TradeFill[]> {
    this.before('getRecentFills');
    return this.trades
      .filter((t) => t.symbol === symbol && t.time >= startTime)
      .slice(-limit)
      .map((t) => ({
        fillId: String(t.id),
        orderId: t.orderId,
        side: t.side,
        price: t.price,
        qty: t.qty,
        realizedPnl: t.realizedPnl,
        commission: t.commission,
        commissionAsset: 'USDT',
        time: t.time,
      }));
  }

  async readMicroBurstEntryRisk(
    symbol: string,
    leverage: number,
  ): Promise<MicroBurstEntryRiskEvidence | null> {
    this.before('readMicroBurstEntryRisk');
    if (this.position(symbol) || this.leverage.get(symbol) !== leverage) return null;
    const account = await this.getUSDTAccountSnapshot();
    const available = Math.min(this.walletUsdt, account.availableBalance ?? 0);
    if (!(available > 0)) return null;
    return {
      source: 'BINANCE_ISOLATED_USDT_TIERS_V1',
      // Sealed with the exchange clock, as the adapter does (getServerTime).
      observedAtMs: this.serverNow(),
      availableWallet: available,
      equity: account.equityTotal,
      takerFeeRate: this.takerFeeRate,
      liquidationFeeRate: this.liquidationFeeRate,
      leverage,
      positionSide: 'BOTH',
      marginType: 'ISOLATED',
      brackets: [
        {
          notionalFloor: 0,
          notionalCap: this.filters.get(symbol)?.notionalCap ?? 50_000,
          initialLeverage: 50,
          maintMarginRatio: 0.004,
          cum: 0,
        },
      ],
    };
  }

  async readMicroBurstExitCosts(
    symbol: string,
    entryOrderId: string,
    quantity: number,
    sinceMs: number,
  ): Promise<{ observedAtMs: number; residualCostBps: number } | null> {
    this.before('readMicroBurstExitCosts');
    const through = this.now();
    const fills = this.trades.filter(
      (t) => t.symbol === symbol && t.time >= sinceMs && t.time <= through,
    );
    if (!fills.length || fills.some((t) => t.orderId !== entryOrderId)) return null;
    const filled = round8(fills.reduce((sum, t) => sum + t.qty, 0));
    if (filled !== round8(quantity)) return null;
    const notional = fills.reduce((sum, t) => sum + t.qty * t.price, 0);
    const commission = fills.reduce((sum, t) => sum + t.commission, 0);
    const fundingCost = -this.income
      .filter((i) => i.symbol === symbol && i.time > sinceMs && i.time <= through)
      .reduce((sum, i) => sum + i.amount, 0);
    return {
      observedAtMs: through,
      residualCostBps:
        (commission / notional + Math.max(0, fundingCost) / notional + this.takerFeeRate) * 10_000,
    };
  }

  async readMicroBurstSettlement(
    identity: MicroBurstSettlementIdentity,
  ): Promise<MicroBurstSettlementEvidence | null> {
    this.before('readMicroBurstSettlement');
    return this.settlement(identity);
  }

  async readMicroFlatAndOpenOrders(symbol: string): Promise<MicroFlatObservation | null> {
    const startedAtMs = this.now();
    this.before('readMicroFlatAndOpenOrders');
    if (this.position(symbol) || this.workingStops(symbol).length) return null;
    return {
      source: 'BINANCE_FRESH_FLAT_AND_ALL_OPEN_ORDERS',
      symbol,
      startedAtMs,
      observedAtMs: this.now(),
      regularOpenOrders: 0,
      algoOpenOrders: 0,
    };
  }

  // ── entries ────────────────────────────────────────────────────────────────

  async setLeverage(symbol: string, leverage: number): Promise<void> {
    this.before('setLeverage');
    this.leverage.set(symbol, leverage);
  }

  async ensureMarginType(
    symbol?: string,
    marginType: 'ISOLATED' | 'CROSSED' = 'ISOLATED',
  ): Promise<void> {
    this.before('ensureMarginType');
    if (symbol) this.marginTypes.set(symbol, marginType === 'ISOLATED' ? 'isolated' : 'cross');
  }

  async marketOpen(
    symbol: string,
    side: Side,
    quantity: number,
    clientOrderId?: string,
    beforeSend?: () => Promise<boolean> | boolean,
  ): Promise<MarketOpenReceipt> {
    if (beforeSend && !(await beforeSend()))
      throw Object.assign(new Error('ENTRY_IDENTITY_NOT_CURRENT_BEFORE_SEND'), {
        code: 'ENTRY_IDENTITY_NOT_CURRENT_BEFORE_SEND',
        transportAttempted: false,
      });
    const fault = this.take('marketOpen');
    this.count('marketOpen');
    const orderSide: OrderSide = side === 'LONG' ? 'BUY' : 'SELL';
    if (fault?.type === 'error') throw this.transport(fault);
    if (fault?.type === 'expired') {
      const order = this.recordOrder(symbol, orderSide, quantity, false, clientOrderId);
      order.status = 'EXPIRED';
      return { avgPrice: 0, orderId: order.orderId, executedQty: 0, status: 'EXPIRED' };
    }
    if (fault?.type === 'hang') {
      if (fault.executed) this.executeMarket(symbol, orderSide, quantity, false, clientOrderId);
      return new Promise<MarketOpenReceipt>(() => {});
    }
    if (fault?.type === 'timeout') {
      if (fault.executed) this.executeMarket(symbol, orderSide, quantity, false, clientOrderId);
      throw Object.assign(new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT'), {
        transportAttempted: true,
      });
    }
    const fillQty =
      fault?.type === 'partial' ? this.roundQty(symbol, quantity * fault.ratio) : quantity;
    const order = this.executeMarket(symbol, orderSide, fillQty, false, clientOrderId);
    if (fillQty !== quantity) {
      order.origQty = quantity;
      order.status = 'EXPIRED';
    }
    return {
      avgPrice: this.resultWithoutAvgPrice ? 0 : order.avgPrice,
      orderId: order.orderId,
      executedQty: order.executedQty,
      status: order.status,
    };
  }

  async readMarketOpenByClientOrderId(
    symbol: string,
    clientOrderId: string,
    expected?: EntryRecoveryExpectation,
  ): Promise<{ avgPrice: number; orderId: string } | null> {
    this.before('readMarketOpenByClientOrderId');
    const order = this.orderByClientId(symbol, clientOrderId);
    if (!order || order.reduceOnly) throw simUnknownOrder();
    if (!['NEW', 'PARTIALLY_FILLED', 'FILLED'].includes(order.status))
      throw new Error(`market open reconciliation returned non-accepted status: ${order.status}`);
    if (
      expected &&
      (order.status !== 'FILLED' ||
        order.side !== (expected.side === 'LONG' ? 'BUY' : 'SELL') ||
        order.executedQty !== expected.quantity ||
        order.time < expected.notBeforeMs)
    )
      throw new Error('ENTRY_RECOVERY_EXECUTION_MISMATCH');
    return { avgPrice: order.avgPrice, orderId: order.orderId };
  }

  async readMarketOpenEvidence(
    symbol: string,
    clientOrderId: string,
  ): Promise<{ avgPrice: number; orderId: string } | null> {
    this.before('readMarketOpenEvidence');
    const order = this.orderByClientId(symbol, clientOrderId);
    if (!order || !['NEW', 'PARTIALLY_FILLED', 'FILLED'].includes(order.status)) return null;
    return { avgPrice: order.avgPrice, orderId: order.orderId };
  }

  async readRecoverableEntryPosition(
    symbol: string,
    clientOrderId: string,
    expected: EntryRecoveryExpectation,
  ): Promise<RecoverableEntryPosition | null> {
    this.before('readRecoverableEntryPosition');
    const order = this.orderByClientId(symbol, clientOrderId);
    const position = this.sidePosition(symbol, expected.side);
    if (
      !order ||
      order.reduceOnly ||
      order.status !== 'FILLED' ||
      order.executedQty !== expected.quantity ||
      order.time < expected.notBeforeMs ||
      !position ||
      position.qtyAbs !== expected.quantity ||
      position.entryPrice !== order.avgPrice
    )
      return null;
    const fills = this.trades.filter((t) => t.orderId === order.orderId);
    return {
      source: 'BINANCE_ORDER_AND_TRADES_V1',
      observedAt: this.now(),
      symbol,
      side: expected.side,
      clientOrderId,
      orderId: order.orderId,
      filledAt: order.updateTime,
      fillIds: fills.map((t) => String(t.id)),
      position,
    };
  }

  // ── protective stops (conditional algo orders) ─────────────────────────────

  async sendStopCloseOnce(request: IdentifiedStopRequest): Promise<StopOrderReceipt> {
    const fault = this.take('sendStopCloseOnce');
    this.count('sendStopCloseOnce');
    if (fault?.type === 'error') throw this.transport(fault);
    if (fault?.type === 'timeout' && !fault.executed)
      throw new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT');
    const stop = this.placeAlgo(request);
    if (fault?.type === 'hidden') stop.hiddenReads = fault.reads;
    if (fault?.type === 'timeout') throw new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT');
    return { clientOrderId: stop.clientAlgoId, orderId: stop.algoId };
  }

  async readStopCloseState(request: IdentifiedStopRequest): Promise<StopOrderState | null> {
    this.before('readStopCloseState');
    const stop = this.matchingStop(request);
    if (!stop || stop.status === 'FINISHED') return null;
    return { clientOrderId: stop.clientAlgoId, orderId: stop.algoId, status: stop.status };
  }

  async readStopCloseByClientOrderId(
    request: IdentifiedStopRequest,
  ): Promise<StopOrderReceipt | null> {
    const fault = this.before('readStopCloseByClientOrderId');
    if (fault?.type === 'latency') await new Promise((resolve) => setTimeout(resolve, fault.ms));
    const stop = this.matchingStop(request);
    return stop?.status === 'NEW'
      ? { clientOrderId: stop.clientAlgoId, orderId: stop.algoId }
      : null;
  }

  async readTriggeredStop(
    request: IdentifiedStopRequest,
    quantity: number,
  ): Promise<(StopOrderReceipt & { executedOrderId: string }) | null> {
    this.before('readTriggeredStop');
    const stop = this.matchingStop(request);
    const order = stop?.actualOrderId ? this.orders.get(stop.actualOrderId) : undefined;
    if (!stop || stop.status !== 'FINISHED' || !order || order.status !== 'FILLED') return null;
    if (round8(order.executedQty) !== round8(quantity)) return null;
    return {
      clientOrderId: stop.clientAlgoId,
      orderId: stop.algoId,
      executedOrderId: order.orderId,
    };
  }

  async readCancelTarget(target: CancelTarget): Promise<'NEW' | 'CANCELED' | 'FILLED' | null> {
    this.before('readCancelTarget');
    const stop = this.algoOrders.get(target.orderId.replace(/^ALGO_/, ''));
    if (!stop) throw simUnknownOrder();
    if (stop.symbol !== target.symbol || stop.triggerPrice !== target.stopPrice) return null;
    if (stop.status === 'NEW') return 'NEW';
    if (stop.status === 'CANCELED' || stop.status === 'EXPIRED') return 'CANCELED';
    return 'FILLED';
  }

  async listCloseOrdersForSide(symbol: string, side: Side) {
    this.before('listCloseOrdersForSide');
    const wanted: OrderSide = side === 'LONG' ? 'SELL' : 'BUY';
    return this.workingStops(symbol)
      .filter((stop) => stop.side === wanted)
      .map((stop) => ({
        orderId: stop.algoId,
        type: 'STOP_MARKET' as const,
        stopPrice: stop.triggerPrice,
        closePosition: stop.closePosition,
        reduceOnly: !stop.closePosition,
        quantity: stop.quantity ?? 0,
        side: stop.side,
        positionSide: stop.positionSide,
        workingType: 'MARK_PRICE' as const,
        owner: isBotProtectionId(stop.clientAlgoId) ? ('BOT' as const) : ('UNKNOWN' as const),
      }));
  }

  async openStopForSide(
    symbol: string,
    side: Side,
  ): Promise<{ stopPrice: number; orderId: string } | null> {
    const [first] = await this.listCloseOrdersForSide(symbol, side);
    return first ? { stopPrice: first.stopPrice, orderId: first.orderId } : null;
  }

  async cancelOrderById(symbol: string, orderId: string): Promise<void> {
    this.before('cancelOrderById');
    const stop = this.algoOrders.get(orderId);
    if (!stop || stop.symbol !== symbol || stop.status !== 'NEW')
      throw new SimExchangeError('Unknown order sent.', -2011);
    this.setAlgoStatus(stop, 'CANCELED');
  }

  async placeStopClose(symbol: string, side: Side, stopPrice: number, qty?: number) {
    this.before('placeStopClose');
    this.placeAlgo({
      symbol,
      side,
      positionSide: 'BOTH',
      triggerPrice: stopPrice,
      closePosition: qty === undefined,
      ...(qty === undefined ? {} : { quantity: qty, reduceOnly: true as const }),
      workingType: 'MARK_PRICE',
      clientOrderId: `ext_sl_${this.nextId()}`,
    });
    return true;
  }

  async placeTpClose(): Promise<boolean> {
    this.before('placeTpClose');
    return false;
  }

  // ── closes ─────────────────────────────────────────────────────────────────

  async sendMarketCloseOnce(request: IdentifiedCloseRequest): Promise<void> {
    const fault = this.take('sendMarketCloseOnce');
    this.count('sendMarketCloseOnce');
    if (fault?.type === 'error') throw this.transport(fault);
    if (fault?.type === 'timeout' && !fault.executed)
      throw new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT');
    const position = this.sidePosition(request.symbol, request.side);
    const orderSide: OrderSide = request.side === 'LONG' ? 'SELL' : 'BUY';
    if (!position) {
      // Reduce-only against a flat position: the venue expires it without a fill.
      const order = this.recordOrder(
        request.symbol,
        orderSide,
        request.quantity,
        true,
        request.clientOrderId,
      );
      order.status = 'EXPIRED';
    } else {
      const quantity = Math.min(position.qtyAbs, request.quantity);
      const order = this.executeMarket(
        request.symbol,
        orderSide,
        quantity,
        true,
        request.clientOrderId,
      );
      order.origQty = request.quantity;
      if (quantity !== request.quantity) order.status = 'EXPIRED';
    }
    this.emitIfFlat(request.symbol);
    if (fault?.type === 'timeout') throw new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT');
  }

  async readMarketCloseByClientOrderId(
    request: IdentifiedCloseRequest,
  ): Promise<IdentifiedCloseEvidence | null> {
    this.before('readMarketCloseByClientOrderId');
    const order = this.orderByClientId(request.symbol, request.clientOrderId);
    if (!order) throw simUnknownOrder();
    if (!order.reduceOnly || order.origQty !== request.quantity) return null;
    if (order.status === 'FILLED' && order.executedQty !== request.quantity) return null;
    return {
      clientOrderId: request.clientOrderId,
      orderId: order.orderId,
      status: order.status,
      executedQuantity: order.executedQty,
    };
  }

  async closeSideMarketSafe(symbol: string, side: Side, qtyAbs: number): Promise<void> {
    this.before('closeSideMarketSafe');
    const position = this.sidePosition(symbol, side);
    if (!position) return;
    this.executeMarket(
      symbol,
      side === 'LONG' ? 'SELL' : 'BUY',
      Math.min(qtyAbs, position.qtyAbs),
      true,
    );
    this.emitIfFlat(symbol);
  }

  // ── portfolio port (trend-ensemble live book) ──────────────────────────────

  /** Current margin type of a symbol as recorded by ensureMarginType (default cross). */
  marginTypeOf(symbol: string): 'isolated' | 'cross' {
    return this.marginTypes.get(symbol) ?? 'cross';
  }

  leverageOf(symbol: string): number {
    return this.leverage.get(symbol) ?? 20;
  }

  async readPortfolioAccount(symbols: readonly string[]): Promise<PortfolioAccountSnapshot> {
    this.before('readPortfolioAccount');
    const account = await this.accountTotals();
    return {
      observedAtMs: this.serverNow(),
      positionMode: this.hedgeMode ? 'HEDGE' : 'ONE_WAY',
      walletBalance: this.walletUsdt,
      availableBalance: account.available,
      equity: account.equity,
      positions: symbols.map((symbol) => {
        const position = this.positions.get(symbol);
        const amt = position?.amt ?? 0;
        const leverage = this.leverageOf(symbol);
        const entry = amt === 0 ? 0 : position!.entryPrice;
        return {
          symbol,
          quantity: amt,
          entryPrice: entry,
          markPrice: this.mark(symbol),
          liquidationPrice:
            amt === 0 ? null : amt > 0 ? entry * (1 - 1 / leverage) : entry * (1 + 1 / leverage),
          leverage,
          marginType: this.marginTypeOf(symbol),
          unrealizedPnl: this.unrealized(symbol),
        };
      }),
    };
  }

  async readPortfolioSymbolRules(symbol: string): Promise<PortfolioSymbolRules> {
    this.before('readPortfolioSymbolRules');
    const filters = this.filters.get(symbol);
    const lot = this.lotLimits.get(symbol);
    if (!filters || !lot) throw new SimExchangeError(`Invalid symbol ${symbol}`, -1121);
    return {
      symbol,
      stepSize: String(filters.stepSize),
      minQty: lot.minQty,
      maxQty: lot.maxQty,
      limitStepSize: String(filters.stepSize),
      limitMaxQty: lot.maxQty,
      minNotional: filters.minNotional,
      tickSize: String(filters.tickSize),
    };
  }

  async readBookTop(symbol: string): Promise<{ bid: number; ask: number }> {
    this.before('readBookTop');
    return this.quote(symbol);
  }

  async submitPortfolioOrderOnce(request: PortfolioOrderRequest): Promise<PortfolioOrderResult> {
    const fault = this.take('submitPortfolioOrderOnce');
    this.count('submitPortfolioOrderOnce');
    if (fault?.type === 'error') throw this.transport(fault);
    if (fault?.type === 'hang') {
      if (fault.executed) this.applyPortfolioOrder(request, 1);
      return new Promise<PortfolioOrderResult>(() => {});
    }
    if (fault?.type === 'timeout') {
      if (fault.executed) this.applyPortfolioOrder(request, 1);
      throw Object.assign(new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT'), {
        transportAttempted: true,
      });
    }
    if (fault?.type === 'expired')
      return this.portfolioResult(this.applyPortfolioOrder(request, 0));
    const ratio = fault?.type === 'partial' ? fault.ratio : 1;
    return this.portfolioResult(this.applyPortfolioOrder(request, ratio));
  }

  async readPortfolioOrder(
    symbol: string,
    clientOrderId: string,
  ): Promise<PortfolioOrderResult | null> {
    this.before('readPortfolioOrder');
    const order = this.orderByClientId(symbol, clientOrderId);
    if (!order) throw simUnknownOrder();
    return this.portfolioResult(order);
  }

  async placePortfolioStopOnce(request: PortfolioStopRequest): Promise<PortfolioStopState> {
    const fault = this.take('placePortfolioStopOnce');
    this.count('placePortfolioStopOnce');
    if (fault?.type === 'error') throw this.transport(fault);
    if (fault?.type === 'timeout' && !fault.executed)
      throw new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT');
    const stop = this.placeAlgo({
      symbol: request.symbol,
      side: request.side === 'SELL' ? 'LONG' : 'SHORT',
      positionSide: 'BOTH',
      triggerPrice: request.triggerPrice,
      closePosition: false,
      quantity: request.quantity,
      reduceOnly: true,
      workingType: 'MARK_PRICE',
      clientOrderId: request.clientOrderId,
    });
    if (fault?.type === 'timeout') throw new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT');
    return this.stopState(stop);
  }

  async listPortfolioStops(symbol: string, prefix: string): Promise<PortfolioStopState[]> {
    this.before('listPortfolioStops');
    return this.workingStops(symbol)
      .filter((stop) => stop.clientAlgoId.startsWith(prefix))
      .map((stop) => this.stopState(stop));
  }

  async readPortfolioStop(
    symbol: string,
    clientOrderId: string,
  ): Promise<PortfolioStopState | null> {
    this.before('readPortfolioStop');
    const stop = [...this.algoOrders.values()].find(
      (o) => o.symbol === symbol && o.clientAlgoId === clientOrderId,
    );
    if (!stop) throw simUnknownOrder();
    return this.stopState(stop);
  }

  async cancelPortfolioStop(symbol: string, algoId: string): Promise<void> {
    this.before('cancelPortfolioStop');
    const stop = this.algoOrders.get(algoId);
    if (!stop || stop.symbol !== symbol || stop.status !== 'NEW')
      throw new SimExchangeError('Unknown order sent.', -2011);
    this.setAlgoStatus(stop, 'CANCELED');
  }

  private stopState(stop: SimAlgoOrder): PortfolioStopState {
    return {
      symbol: stop.symbol,
      clientOrderId: stop.clientAlgoId,
      algoId: stop.algoId,
      side: stop.side,
      quantity: stop.quantity ?? 0,
      triggerPrice: stop.triggerPrice,
      status: stop.status,
    };
  }

  private async accountTotals(): Promise<{ equity: number; available: number }> {
    let unrealized = 0;
    let margin = 0;
    for (const symbol of this.positions.keys()) {
      unrealized += this.unrealized(symbol);
      margin += this.position(symbol)?.isolatedMargin ?? 0;
    }
    return {
      equity: round8(this.walletUsdt + unrealized),
      available: round8(this.walletUsdt - margin + Math.min(0, unrealized)),
    };
  }

  /** Venue checks of a portfolio order, then the fill of `ratio` of it (0 = EXPIRED). */
  private applyPortfolioOrder(request: PortfolioOrderRequest, ratio: number): SimOrder {
    const { symbol } = request;
    const filters = this.filters.get(symbol);
    if (!filters) throw new SimExchangeError(`Invalid symbol ${symbol}`, -1121);
    if (this.orderByClientId(symbol, request.clientOrderId)?.status === 'NEW')
      throw new SimExchangeError('Duplicate clientOrderId.', -4116);
    const { bid, ask } = this.quote(symbol);
    const price = request.side === 'BUY' ? ask : bid;
    const position = this.positions.get(symbol)?.amt ?? 0;
    const signed = request.side === 'BUY' ? request.quantity : -request.quantity;
    let quantity = request.quantity;
    if (request.reduceOnly) {
      if (position === 0 || Math.sign(position) === Math.sign(signed))
        throw this.transport({
          type: 'error',
          code: -2022,
          message: 'ReduceOnly Order is rejected.',
        });
      quantity = Math.min(quantity, Math.abs(position));
    } else {
      if (quantity * price < filters.minNotional)
        throw this.transport({
          type: 'error',
          code: -4164,
          message: `Order's notional must be no smaller than ${filters.minNotional} (unless you choose reduce only).`,
        });
      const opening =
        position !== 0 && Math.sign(position) !== Math.sign(signed)
          ? Math.max(0, quantity - Math.abs(position))
          : quantity;
      const required = (opening * price) / this.leverageOf(symbol);
      const free = this.walletUsdt - this.totalIsolatedMargin();
      if (required > free + 1e-9)
        throw this.transport({ type: 'error', code: -2019, message: 'Margin is insufficient.' });
    }
    const limitMisses =
      request.type === 'LIMIT_IOC' &&
      (request.side === 'BUY' ? ask > (request.price ?? 0) : bid < (request.price ?? Infinity));
    const fillQty = limitMisses ? 0 : this.roundQty(symbol, quantity * ratio);
    let order: SimOrder;
    if (fillQty > 0) {
      order = this.executeMarket(
        symbol,
        request.side,
        fillQty,
        request.reduceOnly,
        request.clientOrderId,
      );
    } else {
      order = this.recordOrder(
        symbol,
        request.side,
        request.quantity,
        request.reduceOnly,
        request.clientOrderId,
      );
    }
    order.type = request.type === 'LIMIT_IOC' ? 'LIMIT' : 'MARKET';
    order.origQty = request.quantity;
    if (order.executedQty !== request.quantity) order.status = 'EXPIRED';
    this.emitIfFlat(symbol);
    return order;
  }

  private totalIsolatedMargin(): number {
    let margin = 0;
    for (const symbol of this.positions.keys())
      margin += this.position(symbol)?.isolatedMargin ?? 0;
    return margin;
  }

  private portfolioResult(order: SimOrder): PortfolioOrderResult {
    return {
      clientOrderId: order.clientOrderId ?? '',
      orderId: order.orderId,
      symbol: order.symbol,
      side: order.side,
      status: order.status,
      origQty: order.origQty,
      executedQty: order.executedQty,
      avgPrice: order.avgPrice,
      reduceOnly: order.reduceOnly,
      updateTimeMs: order.updateTime,
    };
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private settlement(identity: MicroBurstEconomicIdentity): MicroBurstSettlementEvidence | null {
    const orderIds = [identity.entryOrderId, ...identity.closeOrderIds];
    const window = this.trades.filter(
      (t) =>
        t.symbol === identity.symbol &&
        t.time >= identity.openedAtMs &&
        t.time <= identity.closedAtMs,
    );
    if (!window.length || window.some((t) => !orderIds.includes(t.orderId))) return null;
    const ordersFilled = orderIds.every((id) => {
      const order = this.orders.get(id);
      return !!order && order.executedQty > 0 && ['FILLED', 'EXPIRED'].includes(order.status);
    });
    const observedAtMs = this.now();
    return {
      source: 'BINANCE_EXACT_ORDERS_TRADES_AND_INCOME_V1',
      observedAtMs,
      fillsComplete: true,
      fundingComplete: true,
      fundingFromMs: identity.openedAtMs,
      fundingThroughMs: identity.closedAtMs,
      exactOrdersFilledAndPositionFlat: ordersFilled && !this.position(identity.symbol),
      fills: window.map((t) => ({
        id: String(t.id),
        orderId: t.orderId,
        symbol: t.symbol,
        side: t.side,
        quantity: t.qty,
        price: t.price,
        eventTimeMs: t.time,
        realizedPnlUsdt: t.realizedPnl,
        commission: t.commission,
        commissionAsset: 'USDT',
      })),
      funding: this.income
        .filter(
          (i) =>
            i.symbol === identity.symbol &&
            i.time >= identity.openedAtMs &&
            i.time <= identity.closedAtMs,
        )
        .map((i) => ({
          id: String(i.tranId),
          tradeId: identity.tradeId,
          symbol: i.symbol,
          asset: 'USDT',
          amount: i.amount,
          eventTimeMs: i.time,
        })),
    };
  }

  private placeAlgo(request: IdentifiedStopRequest): SimAlgoOrder {
    const mark = this.mark(request.symbol);
    const side: OrderSide = request.side === 'LONG' ? 'SELL' : 'BUY';
    if ([...this.algoOrders.values()].some((o) => o.clientAlgoId === request.clientOrderId))
      throw new SimExchangeError('Duplicate clientAlgoId.', -4116);
    if (side === 'SELL' ? request.triggerPrice >= mark : request.triggerPrice <= mark)
      throw new SimExchangeError('Order would immediately trigger.', -2021);
    if (
      request.closePosition &&
      this.workingStops(request.symbol).some((o) => o.closePosition && o.side === side)
    )
      throw new SimExchangeError('A close-position stop already exists.', -4130);
    const stop: SimAlgoOrder = {
      algoId: String(this.nextId()),
      clientAlgoId: request.clientOrderId,
      symbol: request.symbol,
      side,
      positionSide: 'BOTH',
      triggerPrice: request.triggerPrice,
      closePosition: request.closePosition,
      ...(request.closePosition ? {} : { quantity: request.quantity }),
      status: 'NEW',
      statusHistory: ['NEW'],
      createdAt: this.now(),
      hiddenReads: 0,
    };
    this.algoOrders.set(stop.algoId, stop);
    return stop;
  }

  /** Throws the venue's -2013 when the stop is unknown or not yet visible. */
  private matchingStop(request: IdentifiedStopRequest): SimAlgoOrder | null {
    const stop = [...this.algoOrders.values()].find(
      (o) => o.clientAlgoId === request.clientOrderId,
    );
    if (!stop) throw simUnknownOrder();
    if (stop.hiddenReads > 0) {
      stop.hiddenReads -= 1;
      throw simUnknownOrder();
    }
    const side: OrderSide = request.side === 'LONG' ? 'SELL' : 'BUY';
    const coverage = request.closePosition
      ? stop.closePosition
      : !stop.closePosition && stop.quantity === request.quantity;
    return stop.symbol === request.symbol &&
      stop.side === side &&
      stop.triggerPrice === request.triggerPrice &&
      coverage
      ? stop
      : null;
  }

  private triggerStop(stop: SimAlgoOrder): void {
    const position = this.positions.get(stop.symbol);
    const closes =
      position &&
      position.amt !== 0 &&
      (stop.side === 'SELL' ? position.amt > 0 : position.amt < 0);
    if (!closes) {
      // Reduce-only/close-position with nothing to reduce: the venue expires it.
      this.setAlgoStatus(stop, 'EXPIRED');
      return;
    }
    const quantity = stop.closePosition
      ? Math.abs(position!.amt)
      : Math.min(stop.quantity ?? 0, Math.abs(position!.amt));
    stop.statusHistory.push('TRIGGERING');
    // The venue's MARKET order carries the stop's own client id (c = caid, bot_sl_…) and
    // its fill (ORDER_TRADE_UPDATE) arrives before the ALGO_UPDATE TRIGGERED/FINISHED.
    const order = this.executeMarket(stop.symbol, stop.side, quantity, true, stop.clientAlgoId);
    stop.actualOrderId = order.orderId;
    this.emit({ kind: 'PROTECTIVE_FILL', symbol: stop.symbol });
    stop.statusHistory.push('TRIGGERED');
    this.setAlgoStatus(stop, 'FINISHED');
    this.emitIfFlat(stop.symbol);
  }

  /** Fills `quantity` at the touch and applies position, PnL, fees and wallet changes. */
  private executeMarket(
    symbol: string,
    side: OrderSide,
    quantity: number,
    reduceOnly: boolean,
    clientOrderId?: string,
  ): SimOrder {
    const { bid, ask } = this.quote(symbol);
    const price = side === 'BUY' ? ask : bid;
    const order = this.recordOrder(symbol, side, quantity, reduceOnly, clientOrderId);
    const signed = side === 'BUY' ? quantity : -quantity;
    const position = this.positions.get(symbol) ?? { amt: 0, entryPrice: 0, updateTime: 0 };
    let realizedPnl = 0;
    if (position.amt !== 0 && Math.sign(position.amt) !== Math.sign(signed)) {
      const closing = Math.min(Math.abs(position.amt), quantity);
      realizedPnl = round8((price - position.entryPrice) * closing * Math.sign(position.amt));
      position.amt = this.roundQty(symbol, position.amt + Math.sign(signed) * closing);
      if (position.amt === 0) position.entryPrice = 0;
    } else {
      const total = Math.abs(position.amt) + quantity;
      position.entryPrice = round8(
        (position.entryPrice * Math.abs(position.amt) + price * quantity) / total,
      );
      position.amt = this.roundQty(symbol, position.amt + signed);
    }
    position.updateTime = this.now();
    this.positions.set(symbol, position);
    const commission = round8(price * quantity * this.takerFeeRate);
    this.walletUsdt = round8(this.walletUsdt + realizedPnl - commission);
    this.trades.push({
      id: this.nextId(),
      orderId: order.orderId,
      symbol,
      side,
      qty: quantity,
      price,
      realizedPnl,
      commission,
      time: this.now(),
    });
    order.executedQty = quantity;
    order.avgPrice = price;
    order.status = 'FILLED';
    return order;
  }

  private recordOrder(
    symbol: string,
    side: OrderSide,
    quantity: number,
    reduceOnly: boolean,
    clientOrderId?: string,
  ): SimOrder {
    const now = this.now();
    const order: SimOrder = {
      orderId: String(this.nextId()),
      ...(clientOrderId ? { clientOrderId } : {}),
      symbol,
      side,
      type: 'MARKET',
      reduceOnly,
      origQty: quantity,
      executedQty: 0,
      avgPrice: 0,
      status: 'NEW',
      time: now,
      updateTime: now,
    };
    this.orders.set(order.orderId, order);
    return order;
  }

  private orderByClientId(symbol: string, clientOrderId: string): SimOrder | undefined {
    return [...this.orders.values()].find(
      (o) => o.symbol === symbol && o.clientOrderId === clientOrderId,
    );
  }

  private sidePosition(symbol: string, side: Side): PositionInfo | null {
    const position = this.positions.get(symbol);
    if (!position || position.amt === 0) return null;
    if (side === 'LONG' ? position.amt < 0 : position.amt > 0) return null;
    return this.position(symbol);
  }

  private unrealized(symbol: string): number {
    const position = this.positions.get(symbol);
    if (!position || position.amt === 0) return 0;
    return round8((this.mark(symbol) - position.entryPrice) * position.amt);
  }

  private quote(symbol: string): { bid: number; ask: number } {
    const mark = this.mark(symbol);
    const filters = this.filters.get(symbol) ?? DEFAULT_FILTERS;
    const half = this.spreadTicks * filters.tickSize;
    return {
      bid: Number((mark - half).toFixed(filters.pricePrecision)),
      ask: Number((mark + half).toFixed(filters.pricePrecision)),
    };
  }

  private roundQty(symbol: string, quantity: number): number {
    const filters = this.filters.get(symbol) ?? DEFAULT_FILTERS;
    return Number(quantity.toFixed(filters.qtyPrecision));
  }

  private serverNow(): number {
    return this.now() + this.serverClockOffsetMs;
  }

  private take(method: string): SimFault | undefined {
    return this.faults.get(method)?.shift();
  }

  /** Counts a read and applies a coded error/timeout fault queued for it. */
  private before(method: string): SimFault | undefined {
    const fault = this.take(method);
    this.count(method);
    if (fault?.type === 'error') throw this.transport(fault);
    if (fault?.type === 'timeout') throw new SimExchangeError('ETIMEDOUT', 'ETIMEDOUT');
    return fault;
  }

  private transport(fault: Extract<SimFault, { type: 'error' }>): Error {
    return Object.assign(
      new SimExchangeError(fault.message ?? `simulated ${fault.code}`, fault.code, fault.status),
      { transportAttempted: true },
    );
  }

  private count(method: string): void {
    this.calls[method] = (this.calls[method] ?? 0) + 1;
  }

  private emitIfFlat(symbol: string): void {
    if (this.position(symbol)) return;
    // A closePosition stop has nothing left to close: Binance expires it (EXPIRED, not
    // CANCELED), as testnet did after a manual close.
    for (const stop of this.workingStops(symbol))
      if (stop.closePosition) this.setAlgoStatus(stop, 'EXPIRED');
    this.emit({ kind: 'POSITION_CLOSED', symbol });
  }

  private setAlgoStatus(stop: SimAlgoOrder, status: SimAlgoOrder['status']): void {
    stop.status = status;
    stop.statusHistory.push(status);
  }

  private emit(event: SimAccountEvent): void {
    this.accountEvents.push(event);
    for (const listener of this.listeners) listener(event);
  }

  private nextId(): number {
    this.sequence += 1;
    return this.sequence;
  }
}

/** Same ownership rule as the Binance adapter: entry ids and durable stop ids are BOT. */
function isBotProtectionId(value: string): boolean {
  return value.startsWith('se_') || /^bot_sl_[a-f0-9]{28}$/.test(value);
}

function round8(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}
