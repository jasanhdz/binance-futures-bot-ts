import { describe, expect, it } from 'vitest';
import { roundToStep, stepUnits } from './stepMath';
import { GRID_STEPS, onGridValues } from '../testing/tickGrid';

describe('decimal-safe step/tick math (testnet N2)', () => {
  it('keeps the testnet stop price 45700.2 on its own tick for both sides', () => {
    expect(45700.2 / 0.1).not.toBe(457002); // the float artifact behind N2
    expect(stepUnits(45700.2, 0.1, 'floor')).toBe(457002);
    expect(stepUnits(45700.2, 0.1, 'ceil')).toBe(457002);
    expect(roundToStep(45700.2, 0.1, 'floor')).toBe(45700.2);
    expect(roundToStep(45700.2, '0.1', 'ceil')).toBe(45700.2);
  });

  it('rounds off-grid values in the requested direction', () => {
    expect(roundToStep(45700.25, 0.1, 'floor')).toBe(45700.2);
    expect(roundToStep(45700.25, 0.1, 'ceil')).toBe(45700.3);
    expect(roundToStep(0.046951, 0.00001, 'floor')).toBe(0.04695);
    expect(roundToStep(0.046951, 0.00001, 'ceil')).toBe(0.04696);
    expect(roundToStep(1.2349, 0.001, 'floor')).toBe(1.234);
    expect(roundToStep(100.126, 0.01, 'nearest')).toBe(100.13);
    expect(roundToStep(0.57, 0.01, 'floor')).toBe(0.57);
    expect(roundToStep(16835.795, 0.001, 'floor')).toBe(16835.795);
  });

  it.each(GRID_STEPS)(
    'every on-grid value is its own floor, ceil and nearest (step %s)',
    (step) => {
      for (const value of onGridValues(step)) {
        for (const mode of ['floor', 'ceil', 'nearest'] as const) {
          const rounded = roundToStep(value, Number(step), mode);
          if (rounded !== value) throw new Error(`${value} step ${step} ${mode} -> ${rounded}`);
        }
      }
    },
  );

  it.each(GRID_STEPS)('floor/ceil bracket a value half a step off the grid (step %s)', (step) => {
    const s = Number(step);
    for (const value of onGridValues(step, 1_000, 1e9)) {
      const off = value + s / 2;
      const down = roundToStep(off, s, 'floor');
      const up = roundToStep(off, s, 'ceil');
      if (!(down === value && up > off && Math.abs(up - down - s) <= s * 1e-6))
        throw new Error(`${off} step ${step}: ${down} / ${up}`);
    }
  });

  it('rejects an invalid step', () => {
    expect(() => stepUnits(1, 0, 'floor')).toThrow();
    expect(() => stepUnits(1, Number.NaN, 'floor')).toThrow();
  });
});
