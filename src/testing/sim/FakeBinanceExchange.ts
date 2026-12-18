/**
 * In-memory Binance USDT-M futures simulator of the `PortfolioTradingPort` (the
 * trend-ensemble live book) plus the account summary reads.
 *
 * Test-only. It models just enough of the venue for end-to-end tests of the live executor:
 *
 * - one-way (BOTH) positions with weighted entry price, realized PnL, taker fees and
 *   funding ticks, all reflected in the USDT wallet; ISOLATED/CROSS margin and leverage
 *   per symbol;
 * - a mark price per symbol driven by the test (`setMarkPrice` / `playPath`) and a
 *   one-level book around it (`spreadTicks`, `depthQty`);
 * - MARKET and LIMIT IOC orders with RESULT responses, partial fills (`EXPIRED` with
 *   executedQty > 0) and zero-fill `EXPIRED`;
 * - reduce-only conditional algo STOP_MARKET orders that trigger on the mark price, with
 *   the venue's -2021 "would immediately trigger" check;
 * - exact identity lookups by clientOrderId: an order the venue does not know answers like
 *   Binance does, HTTP 400 `-2013 Order does not exist.` (thrown), never a silent null;
 * - fault injection per method (`inject`): timeouts that did or did not execute, coded
 *   errors (-2019, -1021, -1003/429, 418);
 * - a per-method call counter (`calls`) to assert REST budgets.
 */
import type {
  ExchangeAccountReadPort,
  PortfolioAccountSnapshot,
  PortfolioOrderRequest,
  PortfolioOrderResult,
  PortfolioStopRequest,
  PortfolioStopState,
  PortfolioSymbolRules,
  PortfolioTradingPort,
  USDTAccountSnapshot,
} from '../../exchange/Exchange';

/** Tick/step rules of a simulated symbol. */
export interface SymbolFilters {
  tickSize: number;
  stepSize: number;
  pricePrecision: number;
  qtyPrecision: number;
  minNotional: number;
  notionalCap?: number;
}

/** One side of a simulated position, as the tests read it. */
export interface PositionInfo {
  sideMode: 'BOTH' | 'LONG' | 'SHORT';
  qtyAbs: number;
  entryPrice: number;
  leverage: number;
  isolatedMargin?: number;
  unrealizedPnl?: number;
}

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
  /** submitPortfolioOrderOnce: terminal EXPIRED RESULT without any fill. */
  | { type: 'expired' }
  /** submitPortfolioOrderOnce: only `ratio` of the quantity fills; the rest expires. */
  | { type: 'partial'; ratio: number }
  /** The process dies in flight; the call never returns (`executed` applies). */
  | { type: 'hang'; executed: boolean }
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

export type SimMethod = (keyof ExchangeAccountReadPort | keyof PortfolioTradingPort) & string;

export class FakeBinanceExchange implements ExchangeAccountReadPort, PortfolioTradingPort {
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

  mark(symbol: string): number {
    const price = this.marks.get(symbol);
    if (price === undefined) throw new SimExchangeError(`Invalid symbol ${symbol}`, -1121);
    return price;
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

  // ── session ────────────────────────────────────────────────────────────────

  async startSession(): Promise<void> {
    this.count('startSession');
  }

  async stopSession(): Promise<void> {
    this.count('stopSession');
  }

  async getServerTime(): Promise<number> {
    this.count('getServerTime');
    return this.serverNow();
  }

  async getMarkPrice(symbol: string): Promise<number> {
    this.before('getMarkPrice');
    return this.mark(symbol);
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
    const mark = this.mark(request.symbol);
    if ([...this.algoOrders.values()].some((o) => o.clientAlgoId === request.clientOrderId))
      throw new SimExchangeError('Duplicate clientAlgoId.', -4116);
    if (request.side === 'SELL' ? request.triggerPrice >= mark : request.triggerPrice <= mark)
      throw new SimExchangeError('Order would immediately trigger.', -2021);
    const stop: SimAlgoOrder = {
      algoId: String(this.nextId()),
      clientAlgoId: request.clientOrderId,
      symbol: request.symbol,
      side: request.side,
      positionSide: 'BOTH',
      triggerPrice: request.triggerPrice,
      closePosition: false,
      quantity: request.quantity,
      status: 'NEW',
      statusHistory: ['NEW'],
      createdAt: this.now(),
      hiddenReads: 0,
    };
    this.algoOrders.set(stop.algoId, stop);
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

function round8(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}
