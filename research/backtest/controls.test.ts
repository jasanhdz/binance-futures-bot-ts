import { describe, expect, it } from 'vitest';
import { DAY_MS } from './bars';
import {
  firstActiveIndex,
  percentileRank,
  randomizedSignals,
  signFlipStrategy,
  signalRuns,
} from './controls';
import { runBacktest } from './engine';
import { panelFromCloses } from './testing';

const signals = {
  A: Float64Array.from([0, 0, 1, 1, 1, 0, -1, -1, 0, 1]),
  B: Float64Array.from([Number.NaN, 0, 0, 0.5, 0.5, 0.5, 0.5, 0, 0, 0]),
};

function runLengths(values: Float64Array, from: number): string[] {
  return signalRuns(values, from)
    .map((run) => `${Math.abs(run.value)}x${run.length}`)
    .sort();
}

describe('random control', () => {
  it('preserves run lengths, exposure and listing start', () => {
    const first = firstActiveIndex(signals);
    expect(first).toEqual({ A: 2, B: 3 });
    for (const seed of [1, 2, 3, 4, 5]) {
      const random = randomizedSignals(signals, first, seed, false);
      for (const symbol of ['A', 'B'] as const) {
        const original = signals[symbol];
        const control = random[symbol];
        expect(control.length).toBe(original.length);
        expect(Array.from(control.slice(0, first[symbol])).every((v) => v === 0)).toBe(true);
        // Number of non-zero bars per absolute value is preserved (runs may merge).
        const histogram = (values: Float64Array) =>
          runLengths(values, first[symbol])
            .filter((key) => !key.startsWith('0x'))
            .map((key) => key.split('x'))
            .reduce<Record<string, number>>((acc, [value, length]) => {
              acc[value] = (acc[value] ?? 0) + Number(length);
              return acc;
            }, {});
        expect(histogram(control)).toEqual(histogram(original));
        const exposure = (values: Float64Array) =>
          values.reduce((sum, v) => sum + (Number.isFinite(v) ? Math.abs(v) : 0), 0);
        expect(exposure(control)).toBeCloseTo(exposure(original), 12);
      }
    }
  });

  it('keeps run structure when runs do not merge and differs across seeds', () => {
    const alternating = { A: Float64Array.from([1, 0, 1, 1, 0, 0, 0, 1, 1, 1]) };
    const a = randomizedSignals(alternating, { A: 0 }, 1, true);
    const b = randomizedSignals(alternating, { A: 0 }, 2, true);
    expect(Array.from(a.A).reduce((x, y) => x + y, 0)).toBe(6);
    expect(Array.from(a.A)).not.toEqual(Array.from(b.A));
  });

  it('stays long-only for long-only strategies', () => {
    for (const seed of [1, 2, 3]) {
      const random = randomizedSignals(signals, { A: 0, B: 0 }, seed, true);
      expect(Array.from(random.A).every((v) => v >= 0)).toBe(true);
    }
  });

  it('is deterministic for a seed', () => {
    const a = randomizedSignals(signals, { A: 0, B: 0 }, 7, false);
    const b = randomizedSignals(signals, { A: 0, B: 0 }, 7, false);
    expect(Array.from(a.A)).toEqual(Array.from(b.A));
  });
});

describe('sign flip and ranking', () => {
  it('flips the strategy signals', () => {
    const panel = panelFromCloses({ A: [100, 110, 121] }, DAY_MS);
    const result = runBacktest({
      panel,
      strategy: signFlipStrategy('x', { A: Float64Array.from([1, 1, 1]) }),
      sizing: { mode: 'fixed' },
      costs: { takerFeeBps: 0, slippageBps: 0 },
    });
    expect(result.weights.A[1]).toBe(-1);
    expect(result.equity[2]).toBeLessThan(100_000);
  });

  it('ranks a value within a control distribution', () => {
    expect(percentileRank(5, [1, 2, 3, 4])).toBe(1);
    expect(percentileRank(2, [1, 2, 3, 4])).toBe(0.375);
    expect(percentileRank(Number.NaN, [1])).toBeNaN();
  });
});
