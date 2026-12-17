import { describe, expect, it } from 'vitest';
import { formatDecimal, formatPrice, formatQuantity, stepDecimals } from './format';
import { GRID_STEPS, onGridValues } from '../testing/tickGrid';

describe('stepDecimals', () => {
  it.each([
    ['0.00100000', 3],
    ['0.001', 3],
    [0.001, 3],
    [1e-7, 7],
    ['1e-7', 7],
    [1.5e-7, 8],
    ['1', 0],
    [1, 0],
    ['10', 0],
    [0.5, 1],
    ['0.10', 1],
  ] as const)('%s → %i decimals', (step, decimals) => {
    expect(stepDecimals(step)).toBe(decimals);
  });

  it.each([0, -1, 'abc', ''])('rejects invalid step %s', (step) => {
    expect(() => stepDecimals(step as number)).toThrow(/INVALID_STEP/);
  });
});

describe('formatQuantity', () => {
  it.each([
    // [quantity, step, expected]
    [0.1 + 0.2, '0.1', '0.3'],
    [0.7 - 0.4, '0.1', '0.3'], // 0.29999999999999993
    [0.1 + 0.2, '0.001', '0.300'],
    [1e-7, '0.0000001', '0.0000001'],
    [3e-7, 1e-7, '0.0000003'],
    [0.00000029999999, '0.0000001', '0.0000002'], // rounds down, never up
    [0.0123456, '0.001', '0.012'],
    [1.999, '1', '1'],
    [5, '1', '5'],
    [0.02, '0.001', '0.020'],
    [123456789.123, '0.001', '123456789.123'],
    [1e15, '0.001', '1000000000000000.000'],
    [12.5, '0.5', '12.5'],
    [12.74, '0.5', '12.5'],
    [0, '0.001', '0.000'],
  ] as const)('%s with step %s → %s', (quantity, step, expected) => {
    const text = formatQuantity(quantity, step);
    expect(text).toBe(expected);
    expect(text).not.toMatch(/e/i);
  });

  it.each([NaN, Infinity, -0.1, 1e21])('rejects %s', (quantity) => {
    expect(() => formatQuantity(quantity, '0.001')).toThrow();
  });
});

describe('formatPrice', () => {
  it.each([
    [0.1 + 0.2, '0.01', '0.30'],
    [2345.6789, '0.01', '2345.68'],
    [2345.6749, '0.01', '2345.67'],
    [0.000012345, '0.0000001', '0.0000123'],
    [1e-7, 1e-7, '0.0000001'],
    [65432.1, '0.10', '65432.1'],
    [65432.14, '0.1', '65432.1'],
    [100.25, '0.5', '100.5'],
    [99999999.999, '0.001', '99999999.999'],
    [1234.5, '1', '1235'],
  ] as const)('%s with tick %s → %s', (price, tick, expected) => {
    const text = formatPrice(price, tick);
    expect(text).toBe(expected);
    expect(text).not.toMatch(/e/i);
  });
});

describe('formatDecimal', () => {
  it.each([
    [1e-7, '0.0000001'],
    [0.1 + 0.2, '0.3'],
    [5, '5'],
    [1234.5, '1234.5'],
  ] as const)('%s → %s', (value, expected) => {
    expect(formatDecimal(value)).toBe(expected);
  });
});

describe('tick/step property (testnet N2 rounding class)', () => {
  it.each(GRID_STEPS)('on-grid quantities and prices format to themselves (step %s)', (step) => {
    const decimals = stepDecimals(step);
    for (const value of onGridValues(step)) {
      const expected = value.toFixed(decimals);
      const qty = formatQuantity(value, step);
      const price = formatPrice(value, step);
      if (qty !== expected || price !== expected)
        throw new Error(`${value} step ${step}: qty ${qty} price ${price}`);
    }
  });

  it('a large on-grid quantity is not floored one step down', () => {
    expect(formatQuantity(16835.795, '0.001')).toBe('16835.795');
  });
});
