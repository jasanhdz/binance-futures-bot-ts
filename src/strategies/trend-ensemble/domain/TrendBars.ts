/**
 * OHLCV bars and multi-symbol panels of the frozen trend candidate (moved verbatim from
 * `research/backtest/bars.ts`, which re-exports them: research and the bot build daily
 * bars with this exact code).
 *
 * - `resampleBars` aggregates bars into larger UTC-aligned buckets (1h → 1d). A bucket is
 *   emitted only when complete (24 hourly bars for a day): a day with a missing hour is
 *   dropped and then forward-filled by `buildPanel`.
 * - `buildPanel` aligns several symbols on one time grid. Before a symbol's first bar its
 *   values are NaN (not listed yet); gaps after listing are forward-filled from the last
 *   close with zero volume, so a strategy never sees a hole but also never sees a price
 *   that did not trade.
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export interface Bar {
  readonly openTimeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

/**
 * Aggregates sorted bars into buckets of `targetMs` aligned to the UTC epoch (a 4h bucket
 * starts at 00:00, 04:00, …; a 1d bucket at 00:00 UTC). A bucket is emitted only when it
 * is complete, i.e. it holds `targetMs / sourceMs` source bars, unless `allowPartial`.
 * Source bars must already be aligned to `sourceMs`.
 */
export function resampleBars(
  bars: readonly Bar[],
  sourceMs: number,
  targetMs: number,
  options: { allowPartial?: boolean } = {},
): Bar[] {
  if (targetMs % sourceMs !== 0) throw new Error('target interval must be a multiple of source');
  const expected = targetMs / sourceMs;
  const out: Bar[] = [];
  let bucket = Number.NaN;
  let open = 0;
  let high = 0;
  let low = 0;
  let close = 0;
  let volume = 0;
  let count = 0;
  const flush = (): void => {
    if (count > 0 && (count === expected || options.allowPartial)) {
      out.push({ openTimeMs: bucket, open, high, low, close, volume });
    }
  };
  for (const bar of bars) {
    const start = Math.floor(bar.openTimeMs / targetMs) * targetMs;
    if (start !== bucket) {
      flush();
      bucket = start;
      open = bar.open;
      high = bar.high;
      low = bar.low;
      close = bar.close;
      volume = bar.volume;
      count = 1;
      continue;
    }
    high = Math.max(high, bar.high);
    low = Math.min(low, bar.low);
    close = bar.close;
    volume += bar.volume;
    count += 1;
  }
  flush();
  return out;
}

/** Column arrays for one symbol on the panel grid (NaN before listing). */
export interface SymbolSeries {
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
  /** First grid index with a real bar, or `length` when the symbol never trades. */
  readonly firstIndex: number;
}

export interface Panel {
  readonly intervalMs: number;
  /** Bar open times (ms), strictly increasing, spaced by `intervalMs`. */
  readonly openTimeMs: Float64Array;
  readonly symbols: readonly string[];
  readonly series: Readonly<Record<string, SymbolSeries>>;
}

/**
 * Aligns per-symbol bars on a regular grid from the earliest to the latest bar (or the
 * given bounds). Missing bars after listing are forward-filled (OHLC = previous close,
 * volume 0).
 */
export function buildPanel(
  barsBySymbol: Readonly<Record<string, readonly Bar[]>>,
  interval: number,
  bounds: { fromMs?: number; toMs?: number } = {},
): Panel {
  const symbols = Object.keys(barsBySymbol);
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const symbol of symbols) {
    const bars = barsBySymbol[symbol];
    if (bars.length === 0) continue;
    first = Math.min(first, bars[0].openTimeMs);
    last = Math.max(last, bars[bars.length - 1].openTimeMs);
  }
  if (bounds.fromMs !== undefined) first = Math.ceil(bounds.fromMs / interval) * interval;
  if (bounds.toMs !== undefined) last = Math.min(last, bounds.toMs);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) {
    return { intervalMs: interval, openTimeMs: new Float64Array(0), symbols, series: {} };
  }
  const length = Math.floor((last - first) / interval) + 1;
  const openTimeMs = new Float64Array(length);
  for (let i = 0; i < length; i += 1) openTimeMs[i] = first + i * interval;
  const series: Record<string, SymbolSeries> = {};
  for (const symbol of symbols) {
    const columns = {
      open: new Float64Array(length).fill(Number.NaN),
      high: new Float64Array(length).fill(Number.NaN),
      low: new Float64Array(length).fill(Number.NaN),
      close: new Float64Array(length).fill(Number.NaN),
      volume: new Float64Array(length).fill(Number.NaN),
    };
    let firstIndex = length;
    for (const bar of barsBySymbol[symbol]) {
      const index = Math.round((bar.openTimeMs - first) / interval);
      if (index < 0 || index >= length) continue;
      if ((bar.openTimeMs - first) % interval !== 0) continue;
      columns.open[index] = bar.open;
      columns.high[index] = bar.high;
      columns.low[index] = bar.low;
      columns.close[index] = bar.close;
      columns.volume[index] = bar.volume;
      firstIndex = Math.min(firstIndex, index);
    }
    for (let i = firstIndex + 1; i < length; i += 1) {
      if (Number.isNaN(columns.close[i])) {
        const previous = columns.close[i - 1];
        columns.open[i] = previous;
        columns.high[i] = previous;
        columns.low[i] = previous;
        columns.close[i] = previous;
        columns.volume[i] = 0;
      }
    }
    series[symbol] = { ...columns, firstIndex };
  }
  return { intervalMs: interval, openTimeMs, symbols, series };
}
