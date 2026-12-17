/**
 * Public market data of the daily paper portfolios (trend-ensemble, funding-xs), built
 * exactly as research builds it:
 *
 * - **Daily bars from 1h klines.** Research resamples the data.binance.vision 1h archives
 *   into UTC days and keeps only complete days (24 hours); `buildPanel` forward-fills the
 *   rest. Here the same 1h klines come from `/fapi/v1/klines` (REST, public) and go
 *   through the same `resampleBars`. History starts at `anchorMs`: for the trend candidate
 *   `HISTORY_ANCHOR_DAY` (2020-01-01), like the studies and the monthly monitor, because its
 *   signals are stateful; the funding carry only needs recent bars.
 * - **Next open.** The open of the forming 1h kline that starts a new day is that day's
 *   open (the first trade after the daily close): the execution price of the targets
 *   decided at the previous close.
 * - **Funding.** Real events from `/fapi/v1/fundingRate` (public), timestamps rounded to
 *   the minute as research does.
 *
 * Everything is cached on disk (`<dir>/<SYMBOL>.json`, e.g.
 * `<data_dir>/trend-ensemble/market/`): the first sync downloads the 1h klines from the
 * anchor per symbol (paged; ~7 years for the trend candidate), later syncs only the new
 * hours. A day is final (and cached) only once Binance has published a kline of a later
 * day, so a delayed kline never turns into a missing hour.
 */
import path from 'node:path';
import type { HistoricalMarketDataPort } from '../../../market-data/MarketData';
import type { Logger } from '../../../observability/Logger';
import { type Bar, DAY_MS, HOUR_MS, resampleBars } from '../domain/DailyBars';
import type { FundingEvent } from '../domain/PaperBook';
import { roundFundingTime } from '../domain/Rebalance';
import { readJson, writeJsonAtomic } from './DurableFiles';

export const KLINE_PAGE_LIMIT = 1500;
export const FUNDING_PAGE_LIMIT = 1000;
const CACHE_VERSION = 1;

/** [openTimeMs, open, high, low, close, volume] */
type BarRow = [number, number, number, number, number, number];
/** [timeMs (rounded), rate] */
type FundingRow = [number, number];

interface SymbolCache {
  version: number;
  symbol: string;
  /** Open time of the first day NOT yet final; every earlier complete day is in `bars`. */
  barsThroughMs: number;
  bars: BarRow[];
  /** Final days dropped because some hour was missing (forward-filled by the panel). */
  incompleteDays: number[];
  /** Funding events are cached from this time on (paper start). */
  fundingFromMs: number | null;
  /** Raw time of the last cached funding event (next page starts after it). */
  fundingLastRawMs: number | null;
  funding: FundingRow[];
}

export interface NextOpen {
  readonly dayOpenMs: number;
  readonly open: number;
  /** Kline open time (= dayOpenMs) and the local time it was read. */
  readonly klineOpenTimeMs: number;
  readonly observedAtMs: number;
}

export interface PublicDailyMarketDataSourceOptions {
  readonly port: HistoricalMarketDataPort;
  readonly dir: string;
  readonly symbols: readonly string[];
  readonly anchorMs: number;
  readonly logger: Logger;
  /** Prefix of the log events (`<prefix>_incomplete_days`); default `portfolio`. */
  readonly logPrefix?: string;
  readonly now?: () => number;
  /**
   * Pause between two full kline pages (first trend backfill: ~480 pages of weight 10 for U12),
   * so the backfill never takes a large share of the IP weight budget. Default 1 s.
   */
  readonly pageDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export class PublicDailyMarketDataSource {
  private readonly caches = new Map<string, SymbolCache>();
  private readonly nextOpens = new Map<string, NextOpen>();
  private readonly now: () => number;
  private cancelled = false;

  constructor(private readonly options: PublicDailyMarketDataSourceOptions) {
    this.now = options.now ?? Date.now;
    for (const symbol of options.symbols) this.caches.set(symbol, this.load(symbol));
  }

  private file(symbol: string): string {
    return path.join(this.options.dir, `${symbol}.json`);
  }

  private load(symbol: string): SymbolCache {
    const stored = readJson<SymbolCache>(this.file(symbol));
    if (stored && stored.version === CACHE_VERSION && stored.symbol === symbol) return stored;
    return {
      version: CACHE_VERSION,
      symbol,
      barsThroughMs: this.options.anchorMs,
      bars: [],
      incompleteDays: [],
      fundingFromMs: null,
      fundingLastRawMs: null,
      funding: [],
    };
  }

  private cache(symbol: string): SymbolCache {
    const cache = this.caches.get(symbol);
    if (!cache) throw new Error(`PORTFOLIO_UNKNOWN_SYMBOL:${symbol}`);
    return cache;
  }

  /** Stops any sync in progress at the next page (shutdown); cached days are kept. */
  cancel(): void {
    this.cancelled = true;
  }

  private checkCancelled(): void {
    if (this.cancelled) throw new Error('PORTFOLIO_SYNC_CANCELLED');
  }

  /** Downloads new 1h klines of every symbol and caches the days that became final. */
  async syncBars(): Promise<void> {
    for (const symbol of this.options.symbols) await this.syncSymbolBars(symbol);
  }

  private async syncSymbolBars(symbol: string): Promise<void> {
    const cache = this.cache(symbol);
    const hours: Bar[] = [];
    let cursor = cache.barsThroughMs;
    for (;;) {
      this.checkCancelled();
      const page = await this.options.port.getKlinesRange(symbol, '1h', cursor, KLINE_PAGE_LIMIT);
      const observedAtMs = this.now();
      for (const k of page) {
        if (k.openTime < cache.barsThroughMs) continue;
        if (hours.length && k.openTime <= hours[hours.length - 1].openTimeMs) continue;
        hours.push({
          openTimeMs: k.openTime,
          open: k.open,
          high: k.high,
          low: k.low,
          close: k.close,
          volume: k.volume,
        });
        if (k.openTime % DAY_MS === 0) {
          this.nextOpens.set(symbol, {
            dayOpenMs: k.openTime,
            open: k.open,
            klineOpenTimeMs: k.openTime,
            observedAtMs,
          });
        }
      }
      if (page.length < KLINE_PAGE_LIMIT) break;
      const last = page[page.length - 1].openTime;
      if (last + HOUR_MS <= cursor) break;
      cursor = last + HOUR_MS;
      const pause = this.options.pageDelayMs ?? 1_000;
      if (pause > 0) await (this.options.sleep ?? defaultSleep)(pause);
    }
    if (hours.length === 0) return;
    // A day is final once a kline of a later day exists.
    const finalThrough = Math.floor(hours[hours.length - 1].openTimeMs / DAY_MS) * DAY_MS;
    if (finalThrough <= cache.barsThroughMs) return;
    const finalHours = hours.filter((bar) => bar.openTimeMs < finalThrough);
    const days = resampleBars(finalHours, HOUR_MS, DAY_MS);
    const complete = new Set(days.map((day) => day.openTimeMs));
    const touched = new Set(finalHours.map((bar) => Math.floor(bar.openTimeMs / DAY_MS) * DAY_MS));
    for (const day of touched) if (!complete.has(day)) cache.incompleteDays.push(day);
    for (const day of days)
      cache.bars.push([day.openTimeMs, day.open, day.high, day.low, day.close, day.volume]);
    if (touched.size > complete.size) {
      this.options.logger.warn(`${this.options.logPrefix ?? 'portfolio'}_incomplete_days`, {
        symbol,
        days: [...touched].filter((day) => !complete.has(day)).map(isoDay),
      });
    }
    cache.barsThroughMs = finalThrough;
    writeJsonAtomic(this.file(symbol), cache);
  }

  /** Downloads funding events from `fromMs` (or after the last cached one). */
  async syncFunding(fromMs: number): Promise<void> {
    for (const symbol of this.options.symbols) {
      const cache = this.cache(symbol);
      if (cache.fundingFromMs === null || cache.fundingFromMs > fromMs) {
        cache.fundingFromMs = fromMs;
        cache.fundingLastRawMs = null;
        cache.funding = [];
      }
      let cursor = cache.fundingLastRawMs === null ? fromMs : cache.fundingLastRawMs + 1;
      let changed = false;
      for (;;) {
        this.checkCancelled();
        const page = await this.options.port.getFundingRateHistory(
          symbol,
          cursor,
          FUNDING_PAGE_LIMIT,
        );
        for (const event of page) {
          if (event.fundingTime < cursor || !Number.isFinite(event.fundingRate)) continue;
          cache.funding.push([roundFundingTime(event.fundingTime), event.fundingRate]);
          cache.fundingLastRawMs = event.fundingTime;
          changed = true;
        }
        if (page.length < FUNDING_PAGE_LIMIT || cache.fundingLastRawMs === null) break;
        cursor = cache.fundingLastRawMs + 1;
      }
      if (changed) writeJsonAtomic(this.file(symbol), cache);
    }
  }

  /** Final complete daily bars of a symbol, oldest first. */
  dailyBars(symbol: string): Bar[] {
    return this.cache(symbol).bars.map(([openTimeMs, open, high, low, close, volume]) => ({
      openTimeMs,
      open,
      high,
      low,
      close,
      volume,
    }));
  }

  /** Open time of the first day that is not final yet (every earlier day is cached). */
  barsThroughMs(symbol: string): number {
    return this.cache(symbol).barsThroughMs;
  }

  /** True once Binance returned any kline for the symbol (listed). */
  hasHistory(symbol: string): boolean {
    const cache = this.cache(symbol);
    return cache.bars.length > 0 || cache.barsThroughMs > this.options.anchorMs;
  }

  incompleteDays(symbol: string): readonly number[] {
    return this.cache(symbol).incompleteDays;
  }

  /** Open of the day starting at `dayOpenMs` (first 1h kline of that day), if seen. */
  nextOpen(symbol: string, dayOpenMs: number): NextOpen | undefined {
    const value = this.nextOpens.get(symbol);
    return value && value.dayOpenMs === dayOpenMs ? value : undefined;
  }

  /** Rounded time of the last cached funding event, or null. */
  lastFundingTimeMs(symbol: string): number | null {
    const rows = this.cache(symbol).funding;
    return rows.length ? rows[rows.length - 1][0] : null;
  }

  /** Funding events with rounded timestamp in (fromExclusiveMs, toInclusiveMs], sorted. */
  fundingEvents(symbol: string, fromExclusiveMs: number, toInclusiveMs: number): FundingEvent[] {
    return this.cache(symbol)
      .funding.filter(([timeMs]) => timeMs > fromExclusiveMs && timeMs <= toInclusiveMs)
      .map(([timeMs, rate]) => ({ timeMs, rate }))
      .sort((a, b) => a.timeMs - b.timeMs);
  }

  /** Every cached funding event (rounded timestamps), oldest first, as column arrays. */
  fundingSeries(symbol: string): { length: number; timeMs: Float64Array; rate: Float64Array } {
    const rows = [...this.cache(symbol).funding].sort((a, b) => a[0] - b[0]);
    return {
      length: rows.length,
      timeMs: Float64Array.from(rows, (row) => row[0]),
      rate: Float64Array.from(rows, (row) => row[1]),
    };
  }
}

export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
