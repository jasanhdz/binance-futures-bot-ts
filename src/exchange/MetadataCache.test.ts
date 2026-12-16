import { describe, expect, it, vi } from 'vitest';
import { TtlCache, invalidationFor } from './MetadataCache';

describe('TtlCache', () => {
  it('serves cached values until the TTL elapses, then reloads', async () => {
    let now = 0;
    const cache = new TtlCache<number>(6 * 3_600_000, () => now);
    const load = vi.fn(async () => 42);
    expect(await cache.get('info', load)).toBe(42);
    now = 6 * 3_600_000 - 1;
    expect(await cache.get('info', load)).toBe(42);
    expect(load).toHaveBeenCalledTimes(1);
    now = 6 * 3_600_000;
    expect(cache.peek('info')).toBeUndefined();
    expect(await cache.get('info', load)).toBe(42);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent loads and never caches failures', async () => {
    const cache = new TtlCache<string>(1_000);
    const load = vi.fn(async () => 'v');
    await Promise.all([cache.get('k', load), cache.get('k', load), cache.get('k', load)]);
    expect(load).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async () => {
      throw new Error('down');
    });
    await expect(cache.get('x', failing)).rejects.toThrow('down');
    expect(cache.peek('x')).toBeUndefined();
  });

  it('invalidates one key or everything', async () => {
    const cache = new TtlCache<number>(1_000);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.invalidate('a');
    expect(cache.peek('a')).toBeUndefined();
    expect(cache.peek('b')).toBe(2);
    cache.invalidate();
    expect(cache.size()).toBe(0);
  });
});

describe('invalidationFor', () => {
  it.each([
    [-1111, ['filters']],
    [-4164, ['filters']],
    [-2027, ['brackets', 'leverage']],
    [-4028, ['brackets', 'leverage']],
    [-4061, ['positionMode']],
    [-4048, ['marginType']],
    [-2021, []],
    [undefined, []],
  ] as const)('code %s → %j', (code, kinds) => {
    expect(invalidationFor({ code })).toEqual(kinds);
    expect(invalidationFor({ response: { data: { code } } })).toEqual(kinds);
  });
});
