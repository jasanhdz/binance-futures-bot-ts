/**
 * Datasets for the broad-search screening: the public-archive cache (in-sample months
 * only) and an in-memory version for tests (with truncation, for look-ahead checks).
 */
import {
  type Kline,
  loadFundingRates,
  loadKlinesMonth,
  loadPremiumIndexMonth,
} from '../data/binance-public';
import type { FundingEvent } from '../lib/costs';
import { type BarInterval, type Dataset, IS_END_MS, inSampleMonths } from './screening';
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  type Series,
  resampleSeries,
  seriesFromBars,
  sliceSeries,
} from './series';

const BASE_INTERVAL_MS: Record<'1m' | '5m' | '1h', number> = {
  '1m': MINUTE_MS,
  '5m': 5 * MINUTE_MS,
  '1h': HOUR_MS,
};

abstract class BaseDataset implements Dataset {
  private readonly cache = new Map<string, unknown>();

  protected constructor(
    readonly symbols: readonly string[],
    readonly endMs: number,
  ) {}

  protected abstract base(symbol: string, interval: '1m' | '5m' | '1h'): Series | undefined;
  protected abstract premiumBase(symbol: string): Series | undefined;
  protected abstract fundingBase(symbol: string): readonly FundingEvent[];

  bars(symbol: string, interval: BarInterval): Series | undefined {
    return this.memo(`bars:${interval}:${symbol}`, () => {
      if (interval === '4h' || interval === '1d') {
        const hourly = this.bars(symbol, '1h');
        if (!hourly) return undefined;
        return resampleSeries(hourly, interval === '4h' ? 4 * HOUR_MS : DAY_MS);
      }
      return this.base(symbol, interval);
    });
  }

  premium(symbol: string): Series | undefined {
    return this.memo(`premium:${symbol}`, () => this.premiumBase(symbol));
  }

  funding(symbol: string): readonly FundingEvent[] {
    return this.memo(`funding:${symbol}`, () => this.fundingBase(symbol));
  }

  memo<T>(key: string, build: () => T): T {
    if (this.cache.has(key)) return this.cache.get(key) as T;
    const value = build();
    this.cache.set(key, value);
    return value;
  }
}

/** Reads the data.binance.vision cache; loads only in-sample months (≤ 2023-12). */
export class CachedDataset extends BaseDataset {
  private readonly months: string[];

  constructor(
    private readonly cacheDir: string,
    symbols: readonly string[],
    private readonly fromMs: number,
    endMs: number,
  ) {
    if (endMs > IS_END_MS) throw new Error('CachedDataset: refusing data after the in-sample end');
    super(symbols, endMs);
    this.months = inSampleMonths(fromMs, endMs);
  }

  private load(
    rowsOf: (month: string) => Kline[] | undefined,
    symbol: string,
    ms: number,
    allowNonPositive = false,
  ): Series | undefined {
    const rows: Kline[] = [];
    for (const month of this.months) {
      const monthRows = rowsOf(month);
      if (monthRows) for (const row of monthRows) rows.push(row);
    }
    if (rows.length === 0) return undefined;
    return sliceSeries(
      seriesFromBars(symbol, ms, rows, { allowNonPositive }),
      this.fromMs,
      this.endMs,
    );
  }

  protected base(symbol: string, interval: '1m' | '5m' | '1h'): Series | undefined {
    return this.load(
      (month) => loadKlinesMonth(this.cacheDir, symbol, month, interval),
      symbol,
      BASE_INTERVAL_MS[interval],
    );
  }

  protected premiumBase(symbol: string): Series | undefined {
    return this.load(
      (month) => loadPremiumIndexMonth(this.cacheDir, symbol, month, '1h'),
      symbol,
      HOUR_MS,
      true,
    );
  }

  protected fundingBase(symbol: string): readonly FundingEvent[] {
    return loadFundingRates(this.cacheDir, symbol, this.months)
      .filter((row) => row.timeMs >= this.fromMs && row.timeMs < this.endMs)
      .map((row) => ({ timeMs: row.timeMs, rate: row.rate }));
  }
}

export interface InMemoryData {
  readonly bars: Partial<Record<'1m' | '5m' | '1h', Record<string, Series>>>;
  readonly premium?: Record<string, Series>;
  readonly funding?: Record<string, readonly FundingEvent[]>;
}

/** Test dataset built from explicit series. */
export class InMemoryDataset extends BaseDataset {
  constructor(
    readonly data: InMemoryData,
    symbols: readonly string[],
    endMs: number,
  ) {
    super(symbols, endMs);
  }

  protected base(symbol: string, interval: '1m' | '5m' | '1h'): Series | undefined {
    return this.data.bars[interval]?.[symbol];
  }

  protected premiumBase(symbol: string): Series | undefined {
    return this.data.premium?.[symbol];
  }

  protected fundingBase(symbol: string): readonly FundingEvent[] {
    return this.data.funding?.[symbol] ?? [];
  }

  /** Same data cut at `endMs` (bars opening before it, funding before it). */
  truncate(endMs: number): InMemoryDataset {
    const cut = (record?: Record<string, Series>): Record<string, Series> | undefined =>
      record
        ? Object.fromEntries(
            Object.entries(record).map(([k, s]) => [
              k,
              sliceSeries(s, Number.NEGATIVE_INFINITY, endMs),
            ]),
          )
        : undefined;
    const bars: InMemoryData['bars'] = {};
    for (const interval of ['1m', '5m', '1h'] as const) {
      const record = cut(this.data.bars[interval]);
      if (record) bars[interval] = record;
    }
    const premium = cut(this.data.premium);
    const funding = this.data.funding
      ? Object.fromEntries(
          Object.entries(this.data.funding).map(([k, events]) => [
            k,
            events.filter((e) => e.timeMs < endMs),
          ]),
        )
      : undefined;
    return new InMemoryDataset(
      { bars, ...(premium ? { premium } : {}), ...(funding ? { funding } : {}) },
      this.symbols,
      endMs,
    );
  }
}
