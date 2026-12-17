import { describe, expect, it } from 'vitest';
import { sameEntryPrice } from './entryPrice';

describe('sameEntryPrice', () => {
  it('treats stream (8 dp) and REST (9 dp) roundings of one entry price as the same', () => {
    expect(sameEntryPrice(1467.04926776, 1467.049267759)).toBe(true);
    expect(sameEntryPrice(0.04671, 0.046710000001)).toBe(true);
  });

  it('rejects a change of a tick or more, and invalid values', () => {
    expect(sameEntryPrice(1467.04, 1467.05)).toBe(false);
    expect(sameEntryPrice(0.04671, 0.04672)).toBe(false);
    expect(sameEntryPrice(undefined, 1)).toBe(false);
    expect(sameEntryPrice(0, 0)).toBe(false);
    expect(sameEntryPrice(Number.NaN, 1)).toBe(false);
  });
});
