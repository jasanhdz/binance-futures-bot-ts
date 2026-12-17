/** Test helpers: synthetic bars and panels for the backtester tests. */
import { type Bar, buildPanel, type Panel } from './bars';

export function barsFromPrices(
  startMs: number,
  intervalMs: number,
  rows: readonly (readonly [open: number, close: number])[],
): Bar[] {
  return rows.map(([open, close], i) => ({
    openTimeMs: startMs + i * intervalMs,
    open,
    high: Math.max(open, close),
    low: Math.min(open, close),
    close,
    volume: 1,
  }));
}

/** Panel where each bar opens at the previous close (no gaps) from a close path. */
export function panelFromCloses(
  closesBySymbol: Readonly<Record<string, readonly number[]>>,
  intervalMs: number,
  startMs = Date.UTC(2024, 0, 1),
): Panel {
  const bars: Record<string, Bar[]> = {};
  for (const [symbol, closes] of Object.entries(closesBySymbol)) {
    bars[symbol] = barsFromPrices(
      startMs,
      intervalMs,
      closes.map((close, i) => [i === 0 ? close : closes[i - 1], close] as const),
    );
  }
  return buildPanel(bars, intervalMs);
}
