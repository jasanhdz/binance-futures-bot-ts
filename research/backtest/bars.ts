/**
 * OHLCV bars and multi-symbol panels for the generic candle backtester. `resampleBars`,
 * `buildPanel` and the bar/panel types live in `src/strategies/trend-ensemble/domain/TrendBars.ts`.
 *
 * - `resampleBars` aggregates bars into larger UTC-aligned buckets (1h → 4h → 1d).
 * - `buildPanel` aligns several symbols on one time grid. Before a symbol's first bar its
 *   values are NaN (not listed yet); gaps after listing are forward-filled from the last
 *   close with zero volume, so a strategy never sees a hole but also never sees a price
 *   that did not trade.
 * - `loadHourlyKlines` / `loadFundingEvents` read the public data.binance.vision cache.
 */
import {
  type Market,
  dayRange,
  loadFundingRates,
  loadKlinesDay,
  loadKlinesMonth,
  monthRange,
} from '../data/binance-public';
import type { FundingEvent } from '../lib/costs';
import {
  type Bar,
  DAY_MS,
  HOUR_MS,
  type Panel,
  type SymbolSeries,
  buildPanel,
  resampleBars,
} from '../../src/strategies/trend-ensemble/domain/TrendBars';

// Pure bar/panel code is shared with the bot (single source of truth for the frozen trend
// candidate's daily bars); re-exported so research keeps its import paths.
export { type Bar, DAY_MS, HOUR_MS, type Panel, type SymbolSeries, buildPanel, resampleBars };

/** Parses `1h`, `4h`, `1d`, `15m`, `1w` into milliseconds. */
export function intervalMs(interval: string): number {
  const match = /^(\d+)([mhdw])$/.exec(interval.trim());
  if (!match) throw new Error(`unsupported interval "${interval}"`);
  const unit = { m: 60_000, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS }[
    match[2] as 'm' | 'h' | 'd' | 'w'
  ];
  return Number(match[1]) * unit;
}

/** Keeps only the listed symbols of a panel (same grid). */
export function selectSymbols(panel: Panel, symbols: readonly string[]): Panel {
  const series: Record<string, SymbolSeries> = {};
  for (const symbol of symbols) {
    if (!panel.series[symbol]) throw new Error(`symbol ${symbol} not in panel`);
    series[symbol] = panel.series[symbol];
  }
  return { ...panel, symbols: [...symbols], series };
}

/**
 * Reads 1h klines of a symbol from cached monthly archives (missing months are skipped).
 * `market: 'spot'` reads the spot archives (used for the spot leg of cash-and-carry).
 * `dailyFallback` (USD-M only) reads the month's daily 1h archives when its monthly
 * archive is not cached (data.binance.vision publishes monthly files a few days late).
 */
export function loadHourlyKlines(
  cacheDir: string,
  symbol: string,
  fromDay: string,
  toDay: string,
  market: Market = 'futures-um',
  options: { dailyFallback?: boolean } = {},
): Bar[] {
  const bars: Bar[] = [];
  for (const month of monthRange(fromDay, toDay)) {
    let klines = loadKlinesMonth(cacheDir, symbol, month, '1h', market);
    if (!klines && options.dailyFallback && market === 'futures-um') {
      const days = dayRange(`${month}-01`, lastDayOfMonth(month));
      const daily = days.map((day) => loadKlinesDay(cacheDir, symbol, day, '1h') ?? []).flat();
      klines = daily.length > 0 ? daily : undefined;
    }
    if (!klines) continue;
    for (const k of klines) {
      // Some newer archives use microseconds; normalize to ms.
      const openTimeMs = k.openTimeMs > 1e14 ? Math.floor(k.openTimeMs / 1000) : k.openTimeMs;
      bars.push({
        openTimeMs,
        open: k.open,
        high: k.high,
        low: k.low,
        close: k.close,
        volume: k.volume,
      });
    }
  }
  bars.sort((a, b) => a.openTimeMs - b.openTimeMs);
  const fromMs = Date.parse(`${fromDay}T00:00:00Z`);
  const toMs = Date.parse(`${toDay}T00:00:00Z`) + DAY_MS;
  const deduped: Bar[] = [];
  for (const bar of bars) {
    if (bar.openTimeMs < fromMs || bar.openTimeMs >= toMs) continue;
    if (deduped.length > 0 && deduped[deduped.length - 1].openTimeMs === bar.openTimeMs) continue;
    deduped.push(bar);
  }
  return deduped;
}

/** Last `YYYY-MM-DD` day of a `YYYY-MM` month (UTC). */
export function lastDayOfMonth(month: string): string {
  const [year, m] = month.split('-').map(Number);
  return new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
}

/** Funding events of a symbol from cached monthly `fundingRate` archives. */
export function loadFundingEvents(
  cacheDir: string,
  symbol: string,
  fromDay: string,
  toDay: string,
): FundingEvent[] {
  return loadFundingRates(cacheDir, symbol, monthRange(fromDay, toDay)).map((row) => ({
    timeMs: row.timeMs,
    rate: row.rate,
  }));
}
