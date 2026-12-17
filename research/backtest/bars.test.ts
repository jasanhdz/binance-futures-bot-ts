import { describe, expect, it } from 'vitest';
import {
  type Bar,
  DAY_MS,
  HOUR_MS,
  buildPanel,
  intervalMs,
  resampleBars,
  selectSymbols,
} from './bars';

const T0 = Date.UTC(2024, 0, 1);

function hourly(count: number, start = T0): Bar[] {
  return Array.from({ length: count }, (_, i) => ({
    openTimeMs: start + i * HOUR_MS,
    open: 100 + i,
    high: 100 + i + 0.5,
    low: 100 + i - 0.5,
    close: 100 + i + 0.25,
    volume: 1,
  }));
}

describe('intervals', () => {
  it('parses interval strings', () => {
    expect(intervalMs('1h')).toBe(HOUR_MS);
    expect(intervalMs('4h')).toBe(4 * HOUR_MS);
    expect(intervalMs('1d')).toBe(DAY_MS);
    expect(intervalMs('15m')).toBe(15 * 60_000);
    expect(() => intervalMs('1x')).toThrow();
  });
});

describe('resampleBars', () => {
  it('aggregates 1h into UTC-aligned 4h bars with correct OHLCV', () => {
    const out = resampleBars(hourly(8), HOUR_MS, 4 * HOUR_MS);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({
      openTimeMs: T0,
      open: 100,
      high: 103.5,
      low: 99.5,
      close: 103.25,
      volume: 4,
    });
    expect(out[1].openTimeMs).toBe(T0 + 4 * HOUR_MS);
    expect(out[1].open).toBe(104);
  });

  it('drops incomplete buckets unless allowed', () => {
    // Starts at 02:00: the first 4h bucket (00:00-04:00) has only 2 bars.
    const bars = hourly(10, T0 + 2 * HOUR_MS);
    expect(resampleBars(bars, HOUR_MS, 4 * HOUR_MS).map((b) => b.openTimeMs)).toEqual([
      T0 + 4 * HOUR_MS,
      T0 + 8 * HOUR_MS,
    ]);
    expect(resampleBars(bars, HOUR_MS, 4 * HOUR_MS, { allowPartial: true })).toHaveLength(3);
  });

  it('is consistent: 1h→1d equals 1h→4h→1d', () => {
    const bars = hourly(72);
    const direct = resampleBars(bars, HOUR_MS, DAY_MS);
    const viaFour = resampleBars(resampleBars(bars, HOUR_MS, 4 * HOUR_MS), 4 * HOUR_MS, DAY_MS);
    expect(viaFour).toEqual(direct);
    expect(direct).toHaveLength(3);
  });

  it('rejects non-multiple intervals', () => {
    expect(() => resampleBars(hourly(3), 4 * HOUR_MS, 6 * HOUR_MS)).toThrow();
  });
});

describe('buildPanel', () => {
  it('aligns symbols, NaN before listing, forward-fills gaps', () => {
    const a = hourly(5);
    const b = hourly(5).slice(2); // listed at index 2
    const withGap = [...b.slice(0, 1), ...b.slice(2)]; // index 3 missing
    const panel = buildPanel({ A: a, B: withGap }, HOUR_MS);
    expect(panel.openTimeMs.length).toBe(5);
    expect(panel.series.B.firstIndex).toBe(2);
    expect(Number.isNaN(panel.series.B.close[1])).toBe(true);
    expect(panel.series.B.close[3]).toBe(panel.series.B.close[2]);
    expect(panel.series.B.open[3]).toBe(panel.series.B.close[2]);
    expect(panel.series.B.volume[3]).toBe(0);
    expect(panel.series.B.close[4]).toBe(104.25);
    expect(selectSymbols(panel, ['B']).symbols).toEqual(['B']);
    expect(() => selectSymbols(panel, ['C'])).toThrow();
  });
});
