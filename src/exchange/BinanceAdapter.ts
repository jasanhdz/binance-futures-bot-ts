import { createUsdmClient } from './binance/UsdmClient';
import { BinanceRestClient } from './binance/RestClient';
import type { FuturesOrderResult } from './binance/types';
import {
  type Exchange,
  type OpenPositionSummary,
  type PortfolioAccountSnapshot,
  type PortfolioOrderRequest,
  type PortfolioOrderResult,
  type PortfolioOrderStatus,
  type PortfolioStopRequest,
  type PortfolioStopState,
  type PortfolioSymbolRules,
  type PortfolioTradingPort,
  isUnknownOrderError,
} from './Exchange';
import type { BinanceConnection } from '../config/views';
import { type Logger } from '../observability/Logger';
import {
  getRateLimitMetrics,
  isRateLimited,
  noteRateLimitBlockedRequest,
  noteRateLimitFromError,
  parseRateLimitError,
} from './rate-limit';
import { SharedBinanceRateLimiter } from './shared-binance-rate-limit';
import { RequestQueue } from './RequestQueue';
import { invalidationFor } from './MetadataCache';
import { ServerClock, withTimestampRecovery } from './ServerClock';
import { withSignedRequestPolicy } from './SignedClient';
import {
  formatDecimal,
  formatPrice as formatPriceAtTick,
  formatQuantity as formatQuantityAtStep,
} from './format';
import { performance } from 'node:perf_hooks';

type SharedRequestPriority = 'normal' | 'critical';
/** 'order' = order placement/cancel: priority lane, critical rate-limit reserve. */
type RequestPriority = SharedRequestPriority | 'order';

// Request pacing and cache lifetimes (implementation details, not trading decisions).
const DEFAULT_MIN_REQ_GAP_MS = 40;
/** Default `execution.metadata_cache_ttl_ms` (6 h). */
const DEFAULT_METADATA_TTL_MS = 6 * 3_600_000;
const ACCOUNT_INFO_TTL_MS = 250;
const DEFAULT_REQUEST_WEIGHT = 5;
const REQUEST_WEIGHT_WINDOW_MS = 60_000;
/** Local REST weight budget per minute (Binance's hard limit is 2400). */
const MAX_REQUEST_WEIGHT_PER_MINUTE = 2_000;
type HedgeMode = boolean | 'UNKNOWN';

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function isTrueish(v: unknown): boolean {
  return v === true || v === 'true' || v === 'TRUE' || v === 1 || v === '1';
}

import type {
  FundingRateEvent,
  HistoricalKline,
  HistoricalMarketDataPort,
} from '../market-data/MarketData';

/** Operational knobs from the YAML `execution:` section (all optional: safe defaults). */
export interface BinanceExchangeOptions {
  /** `execution.clock_sync_interval_ms`; 0 disables periodic re-sync. */
  clockSyncIntervalMs?: number;
  /** `execution.metadata_cache_ttl_ms`: exchangeInfo, position mode, leverage, margin type. */
  metadataCacheTtlMs?: number;
  /** Local wall clock behind ServerClock (default Date.now; testnet clock-skew injection). */
  localClock?: () => number;
}

/**
 * Binance USD-M adapter: server clock, request pacing (priority lane for orders, shared
 * weight budget, 418/429 cool-down), public historical ranges, a REST account summary and
 * the `PortfolioTradingPort` of the trend-ensemble live book.
 */
export class BinanceExchange implements Exchange, HistoricalMarketDataPort, PortfolioTradingPort {
  /** Server-time offset; every signed request is stamped with `clock.now()`. */
  readonly clock: ServerClock = new ServerClock({
    fetchServerTime: () => this.fetchServerTimeForClock(),
    intervalMs: this.options.clockSyncIntervalMs ?? 60_000,
    logger: this.log,
    localNow: this.options.localClock,
  });

  private cli = withSignedRequestPolicy(
    createUsdmClient({
      baseUrl: this.connection.restBaseUrl,
      apiKey: this.connection.apiKey,
      apiSecret: this.connection.apiSecret,
      now: () => this.nowMs(),
    }),
    { recvWindowMs: this.connection.recvWindowMs, clock: () => this.clock },
  );

  private hedgeCache?: { value: boolean; at: number };

  private exchangeInfoCache?: { data: any; ts: number };

  private marginTypeCache = new Map<string, { type: 'ISOLATED' | 'CROSSED'; ts: number }>();

  private leverageCache = new Map<string, { leverage: number; ts: number }>();

  private marginInflight = new Map<string, Promise<void>>();

  private leverageInflight = new Map<string, Promise<void>>();

  private accountInfoCache?: { data: any; ts: number };

  private readonly requestQueue = new RequestQueue();

  private usdtCache?: { value: number; ts: number };

  private markCache = new Map<string, { price: number; ts: number }>();

  private markPriceInflight?: Promise<void>;

  private nextRequestAt = 0;

  private readonly minReqGapMs = Math.max(0, DEFAULT_MIN_REQ_GAP_MS);

  private readonly recentRequestWeights: Array<{ at: number; weight: number }> = [];

  private readonly sharedRateLimiter = new SharedBinanceRateLimiter(
    '01-Trading-Bot',
    this.connection.rateLimitDbPath,
  );

  private requestMetrics = {
    requests: 0,
    totalWeight: 0,
    weightBlocked: 0,
    cooldownBlocked: 0,
    totalQueueWaitMs: 0,
    totalRequestDurationMs: 0,
    maxQueueWaitMs: 0,
    maxRequestDurationMs: 0,
  };

  private readonly accountInfoTtlMs = ACCOUNT_INFO_TTL_MS;

  /**
   * @param connection venue + credentials, built from the YAML config and .env secrets
   *   (see `binanceConnection` in src/config/views.ts).
   */
  constructor(
    private log: Logger,
    private readonly connection: BinanceConnection,
    private readonly options: BinanceExchangeOptions = {},
  ) {
    const isTestnet = connection.environment === 'testnet';
    void this.enqueue(() => this.cli.futuresPing(), DEFAULT_REQUEST_WEIGHT, 'ping')
      .then(() => {
        this.log.info('binance_connected', {
          net: isTestnet ? 'TESTNET' : 'PROD',
          http: connection.restBaseUrl,
        });
        this.log.info('ping_ok');
      })
      .catch((err: any) => {
        noteRateLimitFromError(err);
        this.log.error('binance_connect_error', { err: err?.message || String(err) });
      });
  }

  /** Server-aligned now for signed timestamps (Date.now() before the first sync). */
  private nowMs(): number {
    return this.clock?.now() ?? Date.now();
  }

  /** Measures the server-time offset now and keeps it fresh in the background. */
  async startClock(): Promise<void> {
    await this.clock.start();
  }

  /** Session start: clock first (every signed request depends on it). */
  async startSession(): Promise<void> {
    await this.startClock();
  }

  async stopSession(): Promise<void> {
    this.stopClock();
  }

  stopClock(): void {
    this.clock?.stop();
  }

  private async fetchServerTimeForClock(): Promise<number> {
    const t: any = await this.runIndependentRead(() => this.cli.futuresTime(), 1, 'server_time');
    return Number((t && t.serverTime) ?? t);
  }

  /**
   * Transport for the endpoints outside the typed client (algo orders, commission
   * rate, open algo orders, server time with an abort signal). Built lazily from
   * `connection` so test doubles created with Object.create get one too.
   */
  private restClient?: BinanceRestClient;

  private get rest(): BinanceRestClient {
    this.restClient ??= new BinanceRestClient({
      baseUrl: this.connection.restBaseUrl,
      apiKey: this.connection.apiKey,
      apiSecret: this.connection.apiSecret,
      now: () => this.nowMs(),
    });
    return this.restClient;
  }

  /**
   * One signed REST call outside the typed client (algo orders, commission rate).
   * Signed at dispatch with the server clock and the configured recvWindow; -1021
   * re-syncs the clock and retries once only when `retry` is set (never for order
   * placement).
   */
  private signedRaw(
    method: 'GET' | 'POST' | 'DELETE',
    endpoint: string,
    params: Record<string, string | number | boolean>,
    options: { retry: boolean; label: string; timeoutMs?: number },
  ): Promise<any> {
    const send = () =>
      this.rest.signed<any>(
        method,
        endpoint,
        { ...params, recvWindow: this.connection.recvWindowMs },
        { label: options.label, timeoutMs: options.timeoutMs },
      );
    return withTimestampRecovery(this.clock, send, options.retry);
  }

  public getRequestMetrics() {
    return {
      ...this.requestMetrics,
      lanes: this.requestQueue.getMetrics(),
      weightUsed: this.getRequestWeightUsed(),
      maxWeightPerMinute: MAX_REQUEST_WEIGHT_PER_MINUTE,
      shared: this.sharedRateLimiter.getMetrics(),
    };
  }

  private enqueue<T>(
    task: () => Promise<T>,
    weight = DEFAULT_REQUEST_WEIGHT,
    endpoint = 'unknown',
    priority: RequestPriority = 'normal',
  ): Promise<T> {
    const enqueuedAt = performance.now();
    const limiterPriority: SharedRequestPriority = priority === 'normal' ? 'normal' : 'critical';
    const run = async () => {
      const queueWaitMs = performance.now() - enqueuedAt;
      this.requestMetrics.totalQueueWaitMs += queueWaitMs;
      this.requestMetrics.maxQueueWaitMs = Math.max(
        this.requestMetrics.maxQueueWaitMs,
        queueWaitMs,
      );
      await this.sharedRateLimiter.acquire(weight, endpoint, limiterPriority);
      while (isRateLimited()) {
        noteRateLimitBlockedRequest();
        this.requestMetrics.cooldownBlocked++;
        await sleep(Math.max(25, Math.min(5_000, getRateLimitMetrics().banUntil - Date.now())));
      }
      const requestWeight = Math.max(1, weight);
      while (this.getRequestWeightUsed() + requestWeight > MAX_REQUEST_WEIGHT_PER_MINUTE) {
        this.requestMetrics.weightBlocked++;
        const oldest = this.recentRequestWeights[0];
        await sleep(Math.max(25, oldest.at + REQUEST_WEIGHT_WINDOW_MS - Date.now()));
      }
      // Request spacing paces reads; orders skip it (they still hold the rate budget above).
      const wait = priority === 'order' ? 0 : Math.max(0, this.nextRequestAt - Date.now());
      if (wait > 0) await sleep(wait);
      try {
        const at = Date.now();
        const requestStartedAt = performance.now();
        this.recentRequestWeights.push({ at, weight: requestWeight });
        this.requestMetrics.requests++;
        this.requestMetrics.totalWeight += requestWeight;
        const result = await task();
        const requestDurationMs = performance.now() - requestStartedAt;
        this.requestMetrics.totalRequestDurationMs += requestDurationMs;
        this.requestMetrics.maxRequestDurationMs = Math.max(
          this.requestMetrics.maxRequestDurationMs,
          requestDurationMs,
        );
        this.nextRequestAt = Date.now() + this.minReqGapMs;
        return result;
      } catch (err) {
        this.nextRequestAt = Date.now() + this.minReqGapMs;
        noteRateLimitFromError(err);
        this.invalidateMetadataFor(err);
        const details = parseRateLimitError(err);
        if (details?.banUntil)
          this.sharedRateLimiter.noteRateLimit(details.banUntil, details.status);
        throw err;
      }
    };

    return this.requestQueue.schedule(run, priority === 'order' ? 'order' : 'normal');
  }

  private getRequestWeightUsed(now = Date.now()): number {
    while (
      this.recentRequestWeights.length &&
      this.recentRequestWeights[0].at <= now - REQUEST_WEIGHT_WINDOW_MS
    ) {
      this.recentRequestWeights.shift();
    }
    return this.recentRequestWeights.reduce((total, item) => total + item.weight, 0);
  }

  private invalidateAccountInfo() {
    this.accountInfoCache = undefined;
  }

  private async getAccountInfo(force = false): Promise<any> {
    const cached = this.accountInfoCache;
    const now = Date.now();
    if (!force && cached && now - cached.ts < this.accountInfoTtlMs) {
      return cached.data;
    }
    try {
      const info = await this.enqueue(
        () => this.cli.futuresAccountInfo(),
        DEFAULT_REQUEST_WEIGHT,
        'account_info',
      );
      this.accountInfoCache = { data: info, ts: Date.now() };
      return info;
    } catch (err) {
      this.invalidateAccountInfo();
      noteRateLimitFromError(err);
      throw err;
    }
  }

  /** Public klines from `startTimeMs` (inclusive), oldest first; includes the forming one. */
  async getKlinesRange(
    symbol: string,
    interval: string,
    startTimeMs: number,
    limit: number,
  ): Promise<HistoricalKline[]> {
    // Binance weight of /fapi/v1/klines grows with the limit (1/2/5/10).
    const weight = limit < 100 ? 1 : limit < 500 ? 2 : limit <= 1000 ? 5 : 10;
    const raw = await this.runIndependentRead(
      () =>
        this.cli.futuresCandles({
          symbol,
          interval: interval as any,
          startTime: startTimeMs,
          limit,
        }),
      weight,
      'klines_range',
      'normal',
    );
    return raw.map((c) => ({
      openTime: Number(c.openTime),
      closeTime: Number(c.closeTime),
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
      volume: Number(c.volume),
    }));
  }

  /** Public funding history from `startTimeMs` (inclusive), oldest first. */
  async getFundingRateHistory(
    symbol: string,
    startTimeMs: number,
    limit: number,
  ): Promise<FundingRateEvent[]> {
    const data = await this.runIndependentRead(
      () => this.cli.futuresFundingRate({ symbol, startTime: startTimeMs, limit }),
      DEFAULT_REQUEST_WEIGHT,
      'funding_rate_history',
      'normal',
    );
    return (Array.isArray(data) ? data : []).map((entry) => ({
      fundingTime: Number(entry.fundingTime),
      fundingRate: Number(entry.fundingRate),
    }));
  }

  private get metadataTtlMs(): number {
    return this.options?.metadataCacheTtlMs ?? DEFAULT_METADATA_TTL_MS;
  }

  private fresh(entry: { ts?: number; at?: number } | undefined): boolean {
    const at = entry?.ts ?? entry?.at;
    return at !== undefined && Date.now() - at < this.metadataTtlMs;
  }

  /**
   * Drops cached metadata that a Binance rejection proves stale (see
   * MetadataCache.invalidationFor). Cheap: the next caller reloads it once.
   */
  private invalidateMetadataFor(error: unknown): void {
    for (const kind of invalidationFor(error)) {
      if (kind === 'filters') this.exchangeInfoCache = undefined;
      else if (kind === 'leverage') this.leverageCache?.clear();
      else if (kind === 'positionMode') this.hedgeCache = undefined;
      else if (kind === 'marginType') this.marginTypeCache?.clear();
      this.log?.warn?.('binance_metadata_invalidated', {
        kind,
        code: (error as { code?: unknown })?.code,
      });
    }
  }

  private async getExchangeInfoSnapshot(): Promise<any> {
    if (this.fresh(this.exchangeInfoCache)) return this.exchangeInfoCache!.data;
    try {
      const data = await this.enqueue(
        () => this.cli.futuresExchangeInfo(),
        DEFAULT_REQUEST_WEIGHT,
        'exchange_info',
      );
      this.exchangeInfoCache = { data, ts: Date.now() };
      return data;
    } catch (err) {
      noteRateLimitFromError(err);
      throw err;
    }
  }

  private async isHedgeMode(): Promise<HedgeMode> {
    if (this.hedgeCache && this.fresh(this.hedgeCache)) return this.hedgeCache.value;
    try {
      const pm: any = await this.enqueue(
        () => (this.cli as any).futuresPositionMode(),
        DEFAULT_REQUEST_WEIGHT,
        'position_mode',
      );
      const val = !!pm?.dualSidePosition;
      this.hedgeCache = { value: val, at: Date.now() };
      return val;
    } catch (err) {
      noteRateLimitFromError(err);
      return 'UNKNOWN';
    }
  }

  /**
   * Plain-decimal price at the symbol's tick (see exchange/format.ts). Without
   * cached filters the value is still sent as a plain decimal, never exponent form.
   */
  /**
   * Audit of the exact decimal strings sent for an order (testnet validation checks
   * that no quantity/price ever leaves in exponent notation).
   */
  /** PRICE_FILTER / (MARKET_)LOT_SIZE of a symbol from the cached exchangeInfo, if loaded. */
  private cachedOrderSteps(symbol: string): {
    tickSize?: string;
    stepSize?: string;
    marketStepSize?: string;
  } {
    const info = this.exchangeInfoCache?.data;
    const entry = info?.symbols?.find?.((x: any) => x.symbol === symbol);
    if (!entry || !Array.isArray(entry.filters)) return {};
    const filter = (type: string) => entry.filters.find((f: any) => f?.filterType === type);
    const lot = filter('LOT_SIZE')?.stepSize;
    const market = filter('MARKET_LOT_SIZE')?.stepSize;
    const valid = (v: unknown) => (typeof v === 'string' && Number(v) > 0 ? v : undefined);
    return {
      tickSize: valid(filter('PRICE_FILTER')?.tickSize),
      stepSize: valid(lot),
      marketStepSize: valid(market) ?? valid(lot),
    };
  }

  private async mutationHedgeMode(): Promise<boolean> {
    const hedge = await this.isHedgeMode();
    if (hedge === 'UNKNOWN') {
      throw new Error('Cannot place order: Binance position mode is unknown');
    }
    return hedge;
  }

  private logOrderParams(
    kind: 'MARKET_OPEN' | 'STOP_MARKET' | 'MARKET_CLOSE',
    symbol: string,
    params: { quantity?: string; triggerPrice?: string },
    clientOrderId?: string,
  ): void {
    this.log.info('order_params_formatted', { kind, symbol, ...params, clientOrderId });
  }

  private formatPrice(symbol: string, price: number): string {
    const { tickSize } = this.cachedOrderSteps(symbol);
    return tickSize ? formatPriceAtTick(price, tickSize) : formatDecimal(price);
  }

  /** Plain-decimal quantity rounded down to the symbol's (market) step size. */
  private formatQuantity(symbol: string, quantity: number, market = true): string {
    const steps = this.cachedOrderSteps(symbol);
    const step = market ? steps.marketStepSize : steps.stepSize;
    return step ? formatQuantityAtStep(quantity, step) : formatDecimal(quantity);
  }

  // ---------- Exchange implementation ----------

  /**
   * Binance server time. Served from the synced ServerClock (no REST call) once it
   * has measured the offset; falls back to GET /fapi/v1/time before that.
   */
  async getServerTime() {
    if (this.clock?.health().syncs) return this.clock.now();
    try {
      const t: any = await this.enqueue(
        () => this.cli.futuresTime(),
        DEFAULT_REQUEST_WEIGHT,
        'server_time',
      );
      return Number((t && t.serverTime) ?? t);
    } catch (err) {
      noteRateLimitFromError(err);
      throw err;
    }
  }

  private async runIndependentRead<T>(
    task: () => Promise<T>,
    weight: number,
    endpoint: string,
    priority: SharedRequestPriority = 'critical',
  ): Promise<T> {
    await this.sharedRateLimiter.acquire(weight, endpoint, priority);
    while (isRateLimited()) {
      noteRateLimitBlockedRequest();
      this.requestMetrics.cooldownBlocked++;
      await sleep(Math.max(25, Math.min(5_000, getRateLimitMetrics().banUntil - Date.now())));
    }
    const requestWeight = Math.max(1, weight);
    while (this.getRequestWeightUsed() + requestWeight > MAX_REQUEST_WEIGHT_PER_MINUTE) {
      this.requestMetrics.weightBlocked++;
      const oldest = this.recentRequestWeights[0];
      await sleep(Math.max(25, oldest.at + REQUEST_WEIGHT_WINDOW_MS - Date.now()));
    }
    this.recentRequestWeights.push({ at: Date.now(), weight: requestWeight });
    this.requestMetrics.requests++;
    this.requestMetrics.totalWeight += requestWeight;
    try {
      return await task();
    } catch (error) {
      noteRateLimitFromError(error);
      this.invalidateMetadataFor(error);
      const details = parseRateLimitError(error);
      if (details?.banUntil) this.sharedRateLimiter.noteRateLimit(details.banUntil, details.status);
      throw error;
    }
  }

  async getUSDTBalance() {
    const now = Date.now();
    if (this.usdtCache && now - this.usdtCache.ts < 5_000) {
      return this.usdtCache.value;
    }
    try {
      const b = await this.enqueue(
        () => this.cli.futuresAccountBalance(),
        DEFAULT_REQUEST_WEIGHT,
        'account_balance',
      );
      const usdt = b.find((x) => x.asset === 'USDT');
      // NINJA v7.0 FIX: Use AVAILABLE balance (free margin) instead of total balance
      // This prevents "Insufficient Margin" errors when other positions are open.
      const value = +(usdt?.availableBalance ?? usdt?.balance ?? '0');
      this.usdtCache = { value, ts: now };
      return value;
    } catch (err) {
      noteRateLimitFromError(err);
      throw err;
    }
  }

  async getUSDTAccountSnapshot() {
    const info = await this.getAccountInfo();
    const usdtAsset = Array.isArray(info.assets)
      ? info.assets.find((asset: any) => asset.asset === 'USDT')
      : undefined;
    const walletBalance =
      this.finiteNumber(info.totalWalletBalance) ?? this.finiteNumber(usdtAsset?.walletBalance);
    const availableBalance =
      this.finiteNumber(info.availableBalance) ?? this.finiteNumber(usdtAsset?.availableBalance);
    const unrealizedPnlTotal =
      this.finiteNumber(info.totalUnrealizedProfit) ??
      this.finiteNumber(usdtAsset?.unrealizedProfit);
    const equityTotal =
      walletBalance !== undefined && unrealizedPnlTotal !== undefined
        ? walletBalance + unrealizedPnlTotal
        : (this.finiteNumber(info.totalMarginBalance) ??
          this.finiteNumber(usdtAsset?.marginBalance));

    return {
      walletBalance,
      availableBalance,
      unrealizedPnlTotal,
      equityTotal,
    };
  }

  /** Every non-flat position of the account, any symbol (REST, never cached). */
  async readOpenPositions(): Promise<OpenPositionSummary[]> {
    const rows = await this.enqueue(() => this.cli.futuresPositionRisk({}), 5, 'open_positions');
    if (!Array.isArray(rows)) throw new Error('POSITION_SNAPSHOT_INVALID');
    return rows
      .map((row) => ({
        symbol: String(row.symbol),
        quantity: Number(row.positionAmt),
        positionSide: (row.positionSide ?? 'BOTH') as OpenPositionSummary['positionSide'],
      }))
      .filter((row) => Number.isFinite(row.quantity) && row.quantity !== 0);
  }

  async getMarkPrice(symbol: string) {
    const cached = this.markCache.get(symbol);
    const now = Date.now();
    if (cached && now - cached.ts < 2_000 && Number.isFinite(cached.price)) {
      return cached.price;
    }

    try {
      if (!this.markPriceInflight) {
        this.markPriceInflight = this.enqueue(async () => {
          const snapshot = await this.cli.futuresMarkPrice();
          const ts = Date.now();
          for (const item of snapshot) {
            const priceVal = Number(item.markPrice);
            if (Number.isFinite(priceVal)) {
              this.markCache.set(item.symbol, { price: priceVal, ts });
            }
          }
        }).finally(() => {
          this.markPriceInflight = undefined;
        });
      }

      await this.markPriceInflight;
      const updated = this.markCache.get(symbol);
      if (!updated) throw new Error('markPrice missing');
      return updated.price;
    } catch (err) {
      noteRateLimitFromError(err);
      if (cached) return cached.price;
      throw err;
    }
  }

  private finiteNumber(value: unknown): number | undefined {
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  /**
   * Leverage is set once per symbol by the trend live book (ISOLATED 2x) and kept in
   * `leverageCache`; this call is a no-op (no REST) when the cached value already
   * matches, and otherwise one POST /fapi/v1/leverage whose response is the
   * verification. Related rejections (-2027/-4028) drop the cache.
   */
  async setLeverage(symbol: string, leverage: number): Promise<void> {
    this.leverageCache ??= new Map();
    this.leverageInflight ??= new Map();
    const cached = this.leverageCache.get(symbol);
    if (cached && this.fresh(cached) && cached.leverage === leverage) {
      this.log.debug('binance_leverage_already_desired', { symbol, leverage });
      return;
    }
    const existing = this.leverageInflight.get(symbol);
    if (existing) {
      await existing.catch(() => undefined);
      return this.setLeverage(symbol, leverage);
    }
    const operation = (async () => {
      try {
        const response: any = await this.enqueue(
          () => this.cli.futuresLeverage({ symbol, leverage }),
          DEFAULT_REQUEST_WEIGHT,
          'leverage_mutation',
          'critical',
        );
        if (
          Number(response?.leverage) !== leverage ||
          (response?.symbol && response.symbol !== symbol)
        )
          throw new Error(`Binance leverage response mismatch: requested ${leverage}`);
        this.leverageCache.set(symbol, { leverage, ts: Date.now() });
        this.log.info('binance_leverage_changed', { symbol, leverage, previous: cached?.leverage });
      } catch (err) {
        noteRateLimitFromError(err);
        this.leverageCache.delete(symbol);
        throw err;
      } finally {
        this.leverageInflight.delete(symbol);
      }
    })();
    this.leverageInflight.set(symbol, operation);
    return operation;
  }

  /** ISOLATED/CROSSED once per symbol; no REST when already set (cached). */
  async ensureMarginType(
    symbol: string,
    marginType: 'ISOLATED' | 'CROSSED' = 'ISOLATED',
  ): Promise<void> {
    this.marginTypeCache ??= new Map();
    this.marginInflight ??= new Map();
    const cached = this.marginTypeCache.get(symbol);
    if (cached && cached.type === marginType && this.fresh(cached)) {
      this.log.debug('binance_margin_already_desired', { symbol, marginType });
      return;
    }
    const existing = this.marginInflight.get(symbol);
    if (existing) {
      await existing.catch(() => undefined);
      return this.ensureMarginType(symbol, marginType);
    }
    const operation = (async () => {
      try {
        await this.enqueue(
          () => this.cli.futuresMarginType({ symbol, marginType }),
          DEFAULT_REQUEST_WEIGHT,
          'margin_mutation',
          'critical',
        );
        this.marginTypeCache.set(symbol, { type: marginType, ts: Date.now() });
        this.log.info('binance_margin_changed', { symbol, marginType });
      } catch (err: any) {
        noteRateLimitFromError(err);
        const msg = (err?.message || err?.msg || '').toString();
        if (err?.code === -4046 || /No need to change margin type/i.test(msg)) {
          this.marginTypeCache.set(symbol, { type: marginType, ts: Date.now() });
          this.log.debug('binance_margin_already_desired', { symbol, marginType });
          return;
        }
        this.marginTypeCache.delete(symbol);
        if (
          /timeout|timed out|fetch failed|network|429|418/i.test(msg) ||
          err?.status === 429 ||
          err?.status === 418
        ) {
          this.log.error('binance_margin_unknown_after_request', {
            symbol,
            marginType,
            error: msg,
          });
          throw new Error(`Binance margin type change is ambiguous for ${symbol}: ${msg}`, {
            cause: err,
          });
        }
        throw err;
      } finally {
        this.marginInflight.delete(symbol);
      }
    })();
    this.marginInflight.set(symbol, operation);
    return operation;
  }

  private async placeAlgoOrderRaw(params: any, method: 'POST' | 'GET' = 'POST'): Promise<any> {
    const { timestamp: _ignored, ...rest } = params ?? {};
    // A new conditional order is never resent on -1021; reads are.
    return this.signedRaw(method, '/fapi/v1/algoOrder', rest, {
      retry: method === 'GET',
      label: 'Raw algo order failed',
    });
  }

  private async cancelAlgoOrderRaw(symbol: string, algoId: string) {
    await this.enqueue(
      () =>
        this.signedRaw(
          'DELETE',
          '/fapi/v1/algoOrder',
          { symbol, algoId },
          { retry: true, label: 'Raw algo cancel failed' },
        ),
      DEFAULT_REQUEST_WEIGHT,
      'protection_algo_cancel',
      'order',
    );
    return true;
  }

  // ── portfolio port (trend-ensemble live book) ──────────────────────────────
  // Fresh REST reads, one transport attempt per mutation, exact identities. Ids are
  // prefixed `te-` (orders) / `te-sl-` (algo stops).

  async readPortfolioAccount(symbols: readonly string[]): Promise<PortfolioAccountSnapshot> {
    const [info, rows, hedge] = await Promise.all([
      this.enqueue(() => this.cli.futuresAccountInfo(), 5, 'portfolio_account'),
      this.enqueue(() => this.cli.futuresPositionRisk({}), 5, 'portfolio_position_risk'),
      this.isHedgeMode(),
    ]);
    if (hedge === 'UNKNOWN') throw new Error('PORTFOLIO_POSITION_MODE_UNKNOWN');
    if (!Array.isArray(rows)) throw new Error('PORTFOLIO_POSITION_SNAPSHOT_INVALID');
    const wallet = this.finiteNumber(info.totalWalletBalance);
    const available = this.finiteNumber(info.availableBalance);
    const unrealized = this.finiteNumber(info.totalUnrealizedProfit);
    const margin = this.finiteNumber(info.totalMarginBalance);
    const equity =
      margin ??
      (wallet !== undefined && unrealized !== undefined ? wallet + unrealized : undefined);
    if (wallet === undefined || available === undefined || equity === undefined)
      throw new Error('PORTFOLIO_ACCOUNT_SNAPSHOT_INVALID');
    const positions = [];
    for (const symbol of symbols) {
      const symbolRows = rows.filter((row) => row.symbol === symbol);
      if (symbolRows.length > 1 || symbolRows.some((row) => row.positionSide !== 'BOTH'))
        throw new Error(`PORTFOLIO_POSITION_NOT_ONE_WAY:${symbol}`);
      const row = symbolRows[0];
      const quantity = row ? Number(row.positionAmt) : 0;
      const markPrice =
        row && Number(row.markPrice) > 0 ? Number(row.markPrice) : await this.getMarkPrice(symbol);
      if (!Number.isFinite(quantity) || !(markPrice > 0))
        throw new Error(`PORTFOLIO_POSITION_INVALID:${symbol}`);
      const liquidation = row ? Number(row.liquidationPrice) : 0;
      positions.push({
        symbol,
        quantity,
        entryPrice: row ? Number(row.entryPrice) : 0,
        markPrice,
        liquidationPrice: quantity !== 0 && liquidation > 0 ? liquidation : null,
        leverage: row ? Number(row.leverage) : (this.leverageCache?.get(symbol)?.leverage ?? NaN),
        marginType: (String(row?.marginType ?? 'cross').toLowerCase() === 'isolated'
          ? 'isolated'
          : 'cross') as 'isolated' | 'cross',
        unrealizedPnl: row ? Number(row.unRealizedProfit) || 0 : 0,
      });
    }
    return {
      observedAtMs: this.nowMs(),
      positionMode: hedge ? 'HEDGE' : 'ONE_WAY',
      walletBalance: wallet,
      availableBalance: available,
      equity,
      positions,
    };
  }

  async readPortfolioSymbolRules(symbol: string): Promise<PortfolioSymbolRules> {
    const info = await this.getExchangeInfoSnapshot();
    const entry = info?.symbols?.find?.((x: any) => x.symbol === symbol);
    if (!entry || !Array.isArray(entry.filters))
      throw new Error(`PORTFOLIO_SYMBOL_UNKNOWN:${symbol}`);
    const filter = (type: string) => entry.filters.find((f: any) => f?.filterType === type);
    const lot = filter('LOT_SIZE');
    const market = filter('MARKET_LOT_SIZE') ?? lot;
    const tick = filter('PRICE_FILTER')?.tickSize;
    const minNotional = Number(filter('MIN_NOTIONAL')?.notional);
    if (
      !lot ||
      !market ||
      !(Number(market.stepSize) > 0) ||
      !(Number(tick) > 0) ||
      !(minNotional > 0)
    )
      throw new Error(`PORTFOLIO_SYMBOL_FILTERS_MISSING:${symbol}`);
    return {
      symbol,
      stepSize: String(market.stepSize),
      minQty: Number(market.minQty),
      maxQty: Number(market.maxQty),
      limitStepSize: String(lot.stepSize),
      limitMaxQty: Number(lot.maxQty),
      minNotional,
      tickSize: String(tick),
    };
  }

  async readBookTop(symbol: string): Promise<{ bid: number; ask: number }> {
    const book = await this.enqueue(
      () => this.cli.futuresBook({ symbol, limit: 5 }),
      2,
      'portfolio_book',
    );
    const bid = Number(book.bids?.[0]?.price);
    const ask = Number(book.asks?.[0]?.price);
    if (!(bid > 0) || !(ask > 0) || ask < bid) throw new Error(`PORTFOLIO_BOOK_INVALID:${symbol}`);
    return { bid, ask };
  }

  async submitPortfolioOrderOnce(request: PortfolioOrderRequest): Promise<PortfolioOrderResult> {
    if (
      !/^te-[A-Za-z0-9-]{1,33}$/.test(request.clientOrderId) ||
      !/^[A-Z0-9]+$/.test(request.symbol) ||
      !['BUY', 'SELL'].includes(request.side) ||
      !(Number.isFinite(request.quantity) && request.quantity > 0) ||
      (request.type === 'LIMIT_IOC' && !(Number(request.price) > 0))
    )
      throw new Error('PORTFOLIO_ORDER_INVALID');
    if (await this.mutationHedgeMode()) throw new Error('PORTFOLIO_ORDER_REQUIRES_ONE_WAY_MODE');
    await this.readPortfolioSymbolRules(request.symbol); // loads the steps used to format
    const limit = request.type === 'LIMIT_IOC';
    const quantity = this.formatQuantity(request.symbol, request.quantity, !limit);
    const params = {
      symbol: request.symbol,
      side: request.side,
      type: limit ? ('LIMIT' as const) : ('MARKET' as const),
      quantity,
      ...(limit
        ? { price: this.formatPrice(request.symbol, request.price!), timeInForce: 'IOC' }
        : {}),
      ...(request.reduceOnly ? { reduceOnly: 'true' as const } : {}),
      newClientOrderId: request.clientOrderId,
      newOrderRespType: 'RESULT' as const,
    };
    this.log.info('order_params_formatted', {
      kind: limit ? 'PORTFOLIO_LIMIT_IOC' : 'PORTFOLIO_MARKET',
      symbol: request.symbol,
      quantity,
      ...(limit ? { price: params.price } : {}),
      reduceOnly: request.reduceOnly,
      clientOrderId: request.clientOrderId,
    });
    try {
      const res = await this.enqueue(
        () => this.cli.futuresOrder(params),
        DEFAULT_REQUEST_WEIGHT,
        'portfolio_order_mutation',
        'order',
      );
      if (res.clientOrderId !== request.clientOrderId || res.symbol !== request.symbol)
        throw Object.assign(new Error('PORTFOLIO_ORDER_ACK_IDENTITY_MISMATCH'), { status: 500 });
      return await this.portfolioOrderResult(res);
    } catch (error) {
      noteRateLimitFromError(error);
      throw error;
    } finally {
      // Even a lost ACK may have changed the account.
      this.invalidateAccountInfo();
    }
  }

  async readPortfolioOrder(
    symbol: string,
    clientOrderId: string,
  ): Promise<PortfolioOrderResult | null> {
    try {
      const order = await this.enqueue(
        () => this.cli.futuresGetOrder({ symbol, origClientOrderId: clientOrderId }),
        1,
        'portfolio_order_lookup',
      );
      if (order.symbol !== symbol || order.clientOrderId !== clientOrderId)
        throw new Error('PORTFOLIO_ORDER_LOOKUP_IDENTITY_MISMATCH');
      return await this.portfolioOrderResult(order);
    } catch (error) {
      noteRateLimitFromError(error);
      if (isUnknownOrderError(error)) return null;
      throw error;
    }
  }

  /**
   * Average fill price of a filled RESULT response that omits `avgPrice` (testnet
   * 2026-12 sent `executedQty`/`cumQty` without `avgPrice`/`cumQuote`; other respTypes
   * omit it too). In order: `cumQuote / executedQty`, the exact order by orderId, the
   * order's own trades. 0 when none is conclusive (the entry then takes the identified
   * lookup path, as before).
   */
  private async resultFillPrice(
    symbol: string,
    res: FuturesOrderResult,
    executedQty: number,
  ): Promise<number> {
    const cumQuote = Number(res.cumQuote);
    if (Number.isFinite(cumQuote) && cumQuote > 0) {
      this.log.info('entry_fill_price_derived', {
        symbol,
        orderId: res.orderId,
        source: 'CUM_QUOTE',
      });
      return cumQuote / executedQty;
    }
    try {
      const order = await this.enqueue(
        () => this.cli.futuresGetOrder({ symbol, orderId: Number(res.orderId) }),
        1,
        'entry_fill_price_order',
      );
      const price = Number(order?.avgPrice);
      if (
        String(order?.orderId) === String(res.orderId) &&
        order.symbol === symbol &&
        Number(order.executedQty) === executedQty &&
        Number.isFinite(price) &&
        price > 0
      ) {
        this.log.info('entry_fill_price_derived', {
          symbol,
          orderId: res.orderId,
          source: 'ORDER',
        });
        return price;
      }
      const trades = await this.enqueue(
        () => this.cli.futuresUserTrades({ symbol, orderId: Number(res.orderId) }),
        5,
        'entry_fill_price_trades',
      );
      const own = (Array.isArray(trades) ? trades : []).filter(
        (t) => String(t.orderId) === String(res.orderId),
      );
      const qty = own.reduce((sum, t) => sum + Number(t.qty), 0);
      const quote = own.reduce((sum, t) => sum + Number(t.qty) * Number(t.price), 0);
      if (own.length && Math.abs(qty - executedQty) <= 1e-9 * executedQty && quote > 0) {
        this.log.info('entry_fill_price_derived', {
          symbol,
          orderId: res.orderId,
          source: 'TRADES',
        });
        return quote / qty;
      }
    } catch (error) {
      noteRateLimitFromError(error);
      this.log.warn('entry_fill_price_unavailable', {
        symbol,
        orderId: res.orderId,
        error: String(error),
      });
      return 0;
    }
    this.log.warn('entry_fill_price_unavailable', { symbol, orderId: res.orderId });
    return 0;
  }

  private async portfolioOrderResult(res: FuturesOrderResult): Promise<PortfolioOrderResult> {
    const executedQty = Number(res.executedQty);
    let avgPrice = Number(res.avgPrice);
    if (!(avgPrice > 0) && executedQty > 0)
      avgPrice = await this.resultFillPrice(res.symbol, res, executedQty);
    const statuses: PortfolioOrderStatus[] = [
      'NEW',
      'PARTIALLY_FILLED',
      'FILLED',
      'CANCELED',
      'EXPIRED',
      'REJECTED',
    ];
    const status = String(res.status) === 'EXPIRED_IN_MATCH' ? 'EXPIRED' : String(res.status);
    if (!statuses.includes(status as PortfolioOrderStatus) || !Number.isFinite(executedQty))
      throw Object.assign(new Error(`PORTFOLIO_ORDER_STATUS_UNKNOWN:${res.status}`), {
        status: 500,
      });
    return {
      clientOrderId: res.clientOrderId,
      orderId: String(res.orderId),
      symbol: res.symbol,
      side: res.side,
      status: status as PortfolioOrderStatus,
      origQty: Number(res.origQty),
      executedQty,
      avgPrice: avgPrice > 0 ? avgPrice : 0,
      reduceOnly: isTrueish(res.reduceOnly),
      updateTimeMs: Number(res.updateTime) || 0,
    };
  }

  async placePortfolioStopOnce(request: PortfolioStopRequest): Promise<PortfolioStopState> {
    if (
      !/^te-sl-[A-Za-z0-9-]{1,30}$/.test(request.clientOrderId) ||
      !(request.quantity > 0) ||
      !(request.triggerPrice > 0)
    )
      throw new Error('PORTFOLIO_STOP_INVALID');
    await this.readPortfolioSymbolRules(request.symbol);
    const params = {
      symbol: request.symbol,
      side: request.side,
      positionSide: 'BOTH',
      algoType: 'CONDITIONAL',
      type: 'STOP_MARKET',
      triggerPrice: this.formatPrice(request.symbol, request.triggerPrice),
      workingType: 'MARK_PRICE',
      quantity: this.formatQuantity(request.symbol, request.quantity),
      reduceOnly: 'true',
      clientAlgoId: request.clientOrderId,
    };
    this.logOrderParams(
      'STOP_MARKET',
      request.symbol,
      { triggerPrice: params.triggerPrice, quantity: params.quantity },
      request.clientOrderId,
    );
    const receipt = await this.enqueue(
      () => this.placeAlgoOrderRaw(params),
      DEFAULT_REQUEST_WEIGHT,
      'portfolio_algo_mutation',
      'order',
    );
    if (receipt?.clientAlgoId !== request.clientOrderId || !/^\d+$/.test(String(receipt?.algoId)))
      throw Object.assign(new Error('PORTFOLIO_STOP_ACK_IDENTITY'), { status: 500 });
    return this.portfolioStopState({ ...receipt, algoStatus: receipt.algoStatus ?? 'NEW' });
  }

  async listPortfolioStops(symbol: string, prefix: string): Promise<PortfolioStopState[]> {
    const orders = await this.enqueue(
      () =>
        this.signedRaw(
          'GET',
          '/fapi/v1/openAlgoOrders',
          { symbol },
          {
            retry: true,
            label: 'open algo orders failed',
          },
        ),
      1,
      'portfolio_open_algo',
    );
    if (!Array.isArray(orders)) throw new Error('PORTFOLIO_OPEN_ALGO_INVALID');
    return orders
      .filter((o: any) => o?.symbol === symbol && String(o.clientAlgoId ?? '').startsWith(prefix))
      .map((o: any) => this.portfolioStopState(o));
  }

  async readPortfolioStop(
    symbol: string,
    clientOrderId: string,
  ): Promise<PortfolioStopState | null> {
    try {
      const order = await this.enqueue(
        () => this.placeAlgoOrderRaw({ clientAlgoId: clientOrderId }, 'GET'),
        1,
        'portfolio_algo_lookup',
      );
      if (!order || order.clientAlgoId !== clientOrderId || order.symbol !== symbol) return null;
      return this.portfolioStopState(order);
    } catch (error) {
      noteRateLimitFromError(error);
      if (isUnknownOrderError(error)) return null;
      throw error;
    }
  }

  async cancelPortfolioStop(symbol: string, algoId: string): Promise<void> {
    await this.cancelAlgoOrderRaw(symbol, algoId);
  }

  private portfolioStopState(order: any): PortfolioStopState {
    const raw = String(order.algoStatus ?? 'NEW');
    const status: PortfolioStopState['status'] =
      raw === 'NEW'
        ? 'NEW'
        : raw === 'TRIGGERING' || raw === 'TRIGGERED'
          ? 'TRIGGERED'
          : raw === 'FINISHED'
            ? 'FINISHED'
            : raw === 'EXPIRED'
              ? 'EXPIRED'
              : 'CANCELED';
    return {
      symbol: String(order.symbol),
      clientOrderId: String(order.clientAlgoId),
      algoId: String(order.algoId),
      side: order.side === 'BUY' ? 'BUY' : 'SELL',
      quantity: Number(order.quantity ?? order.origQty ?? 0),
      triggerPrice: Number(order.triggerPrice),
      status,
    };
  }
}
