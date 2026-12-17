/**
 * Offline fixtures of the trend-ensemble shadow: a fake public Binance port that serves
 * 1h klines and funding events from daily bars, with a controllable server clock. Each
 * daily bar becomes 24 hourly klines whose resampling gives back exactly that bar (first
 * hour carries O/H/L/C and the volume, the other 23 are flat at the close).
 */
import type {
  FundingRateEvent,
  HistoricalKline,
  HistoricalMarketDataPort,
} from '../market-data/MarketData';
import type { Logger } from '../observability/Logger';
import { type Bar, DAY_MS, HOUR_MS } from '../strategies/trend-ensemble/domain/TrendBars';
import type { FundingEvent } from '../strategies/trend-ensemble/domain/TrendPaperBook';

export interface FakeTrendMarket {
  readonly bars: Readonly<Record<string, readonly Bar[]>>;
  readonly funding: Readonly<Record<string, readonly FundingEvent[]>>;
}

export function hourlyFromDaily(bar: Bar): HistoricalKline[] {
  const out: HistoricalKline[] = [];
  for (let h = 0; h < 24; h += 1) {
    const openTime = bar.openTimeMs + h * HOUR_MS;
    const first = h === 0;
    out.push({
      openTime,
      closeTime: openTime + HOUR_MS - 1,
      open: first ? bar.open : bar.close,
      high: first ? bar.high : bar.close,
      low: first ? bar.low : bar.close,
      close: bar.close,
      volume: first ? bar.volume : 0,
    });
  }
  return out;
}

export class FakeTrendPort implements HistoricalMarketDataPort {
  nowMs = 0;
  readonly calls = { klines: 0, funding: 0 };
  /** Hourly klines removed on purpose (missing-hour tests): `${symbol}@${openTime}`. */
  readonly droppedHours = new Set<string>();
  /** Symbols whose klines are withheld (REST lag) while listed here. */
  readonly laggingSymbols = new Set<string>();
  private readonly hours: Record<string, HistoricalKline[]> = {};

  constructor(readonly market: FakeTrendMarket) {
    for (const [symbol, bars] of Object.entries(market.bars))
      this.hours[symbol] = bars.flatMap(hourlyFromDaily);
  }

  async getServerTime(): Promise<number> {
    return this.nowMs;
  }

  async getKlinesRange(
    symbol: string,
    interval: string,
    startTimeMs: number,
    limit: number,
  ): Promise<HistoricalKline[]> {
    if (interval !== '1h') throw new Error(`unexpected interval ${interval}`);
    this.calls.klines += 1;
    if (this.laggingSymbols.has(symbol)) return [];
    const out: HistoricalKline[] = [];
    for (const kline of this.hours[symbol] ?? []) {
      if (kline.openTime < startTimeMs || kline.openTime > this.nowMs) continue;
      if (this.droppedHours.has(`${symbol}@${kline.openTime}`)) continue;
      out.push(kline);
      if (out.length >= limit) break;
    }
    return out;
  }

  async getFundingRateHistory(
    symbol: string,
    startTimeMs: number,
    limit: number,
  ): Promise<FundingRateEvent[]> {
    this.calls.funding += 1;
    const out: FundingRateEvent[] = [];
    for (const event of this.market.funding[symbol] ?? []) {
      if (event.timeMs < startTimeMs || event.timeMs > this.nowMs) continue;
      out.push({ fundingTime: event.timeMs, fundingRate: event.rate });
      if (out.length >= limit) break;
    }
    return out;
  }
}

/** Compact fixture rows → bars/funding. */
export function trendMarketFromRows(input: {
  bars: Readonly<Record<string, readonly number[][]>>;
  funding: Readonly<Record<string, readonly number[][]>>;
}): FakeTrendMarket {
  const bars: Record<string, Bar[]> = {};
  const funding: Record<string, FundingEvent[]> = {};
  for (const [symbol, rows] of Object.entries(input.bars))
    bars[symbol] = rows.map(([openTimeMs, open, high, low, close, volume]) => ({
      openTimeMs,
      open,
      high,
      low,
      close,
      volume,
    }));
  for (const [symbol, rows] of Object.entries(input.funding))
    funding[symbol] = rows.map(([timeMs, rate]) => ({ timeMs, rate }));
  return { bars, funding };
}

/** Deterministic synthetic market: random-walk daily bars and 8h funding. */
export function syntheticTrendMarket(input: {
  symbols: readonly string[];
  fromMs: number;
  days: number;
  seed?: number;
  /** Day index at which each symbol lists (default 0). */
  listingDay?: Readonly<Record<string, number>>;
}): FakeTrendMarket {
  let seed = input.seed ?? 7;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };
  const bars: Record<string, Bar[]> = {};
  const funding: Record<string, FundingEvent[]> = {};
  input.symbols.forEach((symbol, index) => {
    let price = 100 * (index + 1);
    let drift = 0.004 * (index % 2 === 0 ? 1 : -1);
    bars[symbol] = [];
    funding[symbol] = [];
    const listing = input.listingDay?.[symbol] ?? 0;
    for (let day = 0; day < input.days; day += 1) {
      if (day % 60 === 0) drift = -drift;
      const open = price;
      const close = open * (1 + drift + (random() - 0.5) * 0.06);
      const high = Math.max(open, close) * (1 + random() * 0.02);
      const low = Math.min(open, close) * (1 - random() * 0.02);
      price = close;
      const openTimeMs = input.fromMs + day * DAY_MS;
      if (day < listing) continue;
      bars[symbol].push({ openTimeMs, open, high, low, close, volume: 1000 + day });
      for (const hour of [8, 16, 24])
        funding[symbol].push({
          timeMs: openTimeMs + hour * HOUR_MS + 3,
          rate: (random() - 0.3) * 0.0004,
        });
    }
  });
  return { bars, funding };
}

export const silentTrendLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/** Logger that records event names and payloads. */
export function recordingLogger(): Logger & {
  events: { level: string; message: string; context?: unknown }[];
} {
  const events: { level: string; message: string; context?: unknown }[] = [];
  const at =
    (level: string) =>
    (message: string, context?: unknown): void => {
      events.push({ level, message, context });
    };
  return { events, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}
