/**
 * Loads backtest panels from the public data cache: 1h monthly klines resampled to the
 * requested interval, plus funding events, with a coverage summary for reports.
 */
import {
  type Bar,
  DAY_MS,
  HOUR_MS,
  buildPanel,
  loadFundingEvents,
  loadHourlyKlines,
  resampleBars,
} from './bars';
import type { Panel } from './bars';
import type { FundingEvent } from '../lib/costs';

export interface SymbolCoverage {
  readonly symbol: string;
  readonly firstDay: string | undefined;
  readonly lastDay: string | undefined;
  readonly hourlyBars: number;
  /** Hours missing between the first and the last bar. */
  readonly missingHours: number;
  readonly fundingEvents: number;
  readonly firstFundingDay: string | undefined;
}

export interface LoadedData {
  readonly hourly: Readonly<Record<string, readonly Bar[]>>;
  readonly funding: Readonly<Record<string, readonly FundingEvent[]>>;
  readonly coverage: readonly SymbolCoverage[];
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function loadData(
  cacheDir: string,
  symbols: readonly string[],
  fromDay: string,
  toDay: string,
  options: { dailyKlinesFallback?: boolean } = {},
): LoadedData {
  const hourly: Record<string, Bar[]> = {};
  const funding: Record<string, FundingEvent[]> = {};
  const coverage: SymbolCoverage[] = [];
  for (const symbol of symbols) {
    const bars = loadHourlyKlines(cacheDir, symbol, fromDay, toDay, 'futures-um', {
      dailyFallback: options.dailyKlinesFallback,
    });
    const events = loadFundingEvents(cacheDir, symbol, fromDay, toDay);
    hourly[symbol] = bars;
    funding[symbol] = events;
    const first = bars[0]?.openTimeMs;
    const last = bars[bars.length - 1]?.openTimeMs;
    coverage.push({
      symbol,
      firstDay: first === undefined ? undefined : day(first),
      lastDay: last === undefined ? undefined : day(last),
      hourlyBars: bars.length,
      missingHours:
        first === undefined ? 0 : Math.round((last - first) / HOUR_MS) + 1 - bars.length,
      fundingEvents: events.length,
      firstFundingDay: events[0] ? day(events[0].timeMs) : undefined,
    });
  }
  return { hourly, funding, coverage };
}

/** Panel of `symbols` at `intervalMs` (complete UTC-aligned buckets from the 1h bars). */
export function panelAt(data: LoadedData, symbols: readonly string[], intervalMs: number): Panel {
  const bars: Record<string, Bar[]> = {};
  for (const symbol of symbols) {
    const source = data.hourly[symbol] ?? [];
    bars[symbol] = intervalMs === HOUR_MS ? [...source] : resampleBars(source, HOUR_MS, intervalMs);
  }
  return buildPanel(bars, intervalMs);
}

export function barsPerDay(intervalMs: number): number {
  return DAY_MS / intervalMs;
}

/**
 * Spot 1h klines of `symbols` keyed as `<symbol>.SPOT` (the spot legs of cash-and-carry),
 * with the same coverage summary (no funding on spot).
 */
export function loadSpotHourly(
  cacheDir: string,
  symbols: readonly string[],
  fromDay: string,
  toDay: string,
): { hourly: Record<string, Bar[]>; coverage: SymbolCoverage[] } {
  const hourly: Record<string, Bar[]> = {};
  const coverage: SymbolCoverage[] = [];
  for (const symbol of symbols) {
    const bars = loadHourlyKlines(cacheDir, symbol, fromDay, toDay, 'spot');
    const key = `${symbol}.SPOT`;
    hourly[key] = bars;
    const first = bars[0]?.openTimeMs;
    const last = bars[bars.length - 1]?.openTimeMs;
    coverage.push({
      symbol: key,
      firstDay: first === undefined ? undefined : day(first),
      lastDay: last === undefined ? undefined : day(last),
      hourlyBars: bars.length,
      missingHours:
        first === undefined ? 0 : Math.round((last - first) / HOUR_MS) + 1 - bars.length,
      fundingEvents: 0,
      firstFundingDay: undefined,
    });
  }
  return { hourly, coverage };
}
