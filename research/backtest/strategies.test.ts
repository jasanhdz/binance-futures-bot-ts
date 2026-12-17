import { describe, expect, it } from 'vitest';
import { DAY_MS } from './bars';
import type { SymbolHistory } from './engine';
import { runBacktest } from './engine';
import {
  buyAndHold,
  donchianSignal,
  emaCrossSignal,
  ensembleSignal,
  longOnlySignal,
  matrixStrategy,
  tsmomSignal,
  trendStrategy,
} from './strategies';
import { panelFromCloses } from './testing';

function history(closes: readonly number[], highs?: readonly number[], lows?: readonly number[]) {
  const c = Float64Array.from(closes);
  const view: SymbolHistory = {
    length: closes.length,
    openTimeMs: Float64Array.from(closes.map((_, i) => i)),
    open: c,
    high: Float64Array.from(highs ?? closes),
    low: Float64Array.from(lows ?? closes),
    close: c,
    volume: Float64Array.from(closes.map(() => 1)),
  };
  return view;
}

/** Runs a stateful signal over growing prefixes, as the engine does. */
function path(signal: (h: SymbolHistory) => number, closes: readonly number[]): number[] {
  return closes.map((_, i) => signal(history(closes.slice(0, i + 1))));
}

describe('trend signals', () => {
  it('time-series momentum is the sign of the lookback return', () => {
    expect(path(tsmomSignal(2), [10, 11, 12, 11, 9, 13])).toEqual([0, 0, 1, 0, -1, 1]);
  });

  it('Donchian enters on breakouts and exits on the shorter channel', () => {
    const closes = [10, 10, 10, 11, 12, 11.5, 10.9, 9.5, 9.4, 9.6];
    // entry 3, exit 2
    expect(path(donchianSignal(3, 2), closes)).toEqual([0, 0, 0, 1, 1, 1, -1, -1, -1, 0]);
  });

  it('EMA crossover follows the trend after warm-up', () => {
    const up = Array.from({ length: 30 }, (_, i) => 100 + i);
    const down = Array.from({ length: 30 }, (_, i) => 129 - 2 * i);
    const signals = path(emaCrossSignal(3, 10), [...up, ...down]);
    expect(signals.slice(0, 9).every((s) => s === 0)).toBe(true);
    expect(signals[20]).toBe(1);
    expect(signals[59]).toBe(-1);
  });

  it('long-only clips shorts and ensembles average', () => {
    const closes = [10, 9, 8];
    expect(path(longOnlySignal(tsmomSignal(1)), closes)).toEqual([0, 0, 0]);
    const ensemble = ensembleSignal([tsmomSignal(1), () => 1]);
    expect(path(ensemble, closes)).toEqual([0.5, 0, 0]);
  });

  it('long-only ensembles count bearish rules as flat', () => {
    const panel = panelFromCloses({ A: [10, 11, 12, 11.5] }, DAY_MS);
    const strategy = trendStrategy(
      'x',
      [
        { kind: 'tsmom', lookback: 1 },
        { kind: 'tsmom', lookback: 2 },
      ],
      true,
    );
    const result = runBacktest({ panel, strategy, sizing: { mode: 'fixed' } });
    // t=1: only the 1-bar rule has data → 0.5; t=2: both up → 1; t=3 is the last bar.
    expect(Array.from(result.signals.A).slice(0, 3)).toEqual([0, 0.5, 1]);
  });
});

describe('buy-and-hold and matrix strategies', () => {
  it('splits equal weight over listed symbols', () => {
    const panel = panelFromCloses({ A: [1, 1, 1], B: [2, 2, 2] }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: buyAndHold('ew', ['A', 'B']),
      sizing: { mode: 'fixed' },
      costs: { takerFeeBps: 0, slippageBps: 0 },
    });
    expect(result.weights.A[1]).toBeCloseTo(0.5, 12);
    expect(result.weights.B[1]).toBeCloseTo(0.5, 12);
  });

  it('replays a precomputed matrix', () => {
    const panel = panelFromCloses({ A: [1, 2, 4] }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: matrixStrategy('m', { A: Float64Array.from([1, 0, 0]) }),
      sizing: { mode: 'fixed' },
      costs: { takerFeeBps: 0, slippageBps: 0 },
    });
    expect(result.equity[1]).toBe(200_000);
    expect(result.equity[2]).toBe(200_000);
  });
});
