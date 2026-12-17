import { describe, expect, it } from 'vitest';
import { OrderBookSide, type OrderBookSideName } from './OrderBookSide';
import type { OrderBookDepthLevel } from './MarketData';

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Unbounded reference: a plain map sorted on every read. */
function referenceTop(
  book: Map<number, number>,
  side: OrderBookSideName,
  count: number,
): OrderBookDepthLevel[] {
  return [...book.entries()]
    .sort((a, b) => (side === 'BID' ? b[0] - a[0] : a[0] - b[0]))
    .slice(0, count)
    .map(([price, qty]) => ({ price, qty }));
}

describe('OrderBookSide', () => {
  it.each(['BID', 'ASK'] as const)(
    'matches an unbounded reference within the known depth under random updates (%s)',
    (sideName) => {
      for (const seed of [1, 2, 3, 4, 5]) {
        const random = rng(seed);
        const maxLevels = 100;
        const side = new OrderBookSide(sideName, maxLevels);
        const reference = new Map<number, number>();
        const sign = sideName === 'BID' ? -1 : 1;
        let mid = 10_000;
        let trimmedChecks = 0;
        for (let step = 0; step < 4_000; step++) {
          // The touch wanders; levels on the wrong side of mid are deleted like a real stream.
          if (random() < 0.1) mid += random() < 0.5 ? -1 : 1;
          for (const tick of [...reference.keys()])
            if (sign * (tick - mid) <= 0) {
              reference.delete(tick);
              side.set(tick / 100, 0);
            }
          const distance =
            random() < 0.8 ? 1 + Math.floor(random() * 30) : 1 + Math.floor(random() * 600);
          const tick = mid + sign * distance;
          const qty = random() < 0.3 ? 0 : Math.round(random() * 1000) / 10 + 0.1;
          if (qty === 0) reference.delete(tick);
          else reference.set(tick, qty);
          side.set(tick / 100, qty);
          side.trimIfNeeded();

          expect(side.size).toBeLessThanOrEqual(maxLevels + Math.ceil(maxLevels / 4));
          if (side.hasKnownDepth(20)) {
            const expected = referenceTop(reference, sideName, 20).map((level) => ({
              price: level.price / 100,
              qty: level.qty,
            }));
            expect(side.top(20)).toEqual(expected);
            expect(side.bestPrice()).toBe(expected[0]?.price ?? null);
            trimmedChecks++;
          }
        }
        expect(trimmedChecks).toBeGreaterThan(3_000);
      }
    },
  );

  it('trims amortized, keeps the levels nearest the touch and ignores inserts beyond the cut', () => {
    const side = new OrderBookSide('BID', 100);
    for (let price = 1; price <= 125; price++) side.set(price, 1);
    side.trimIfNeeded();
    expect(side.size).toBe(125); // slack not yet exhausted
    side.set(126, 1);
    side.trimIfNeeded();
    expect(side.size).toBe(100);
    expect(side.top(1)).toEqual([{ price: 126, qty: 1 }]);
    expect(side.top(100).at(-1)).toEqual({ price: 27, qty: 1 });
    side.set(5, 3); // beyond the trimmed boundary: unknown region, not inserted
    expect(side.size).toBe(100);
    side.set(26, 2); // the farthest dropped price itself is unknown too
    expect(side.size).toBe(100);
    side.set(26.5, 2); // between the dropped 26 and the retained 27: still known (was empty)
    expect(side.size).toBe(101);
    expect(side.knownLevelCount()).toBe(101);
    side.set(26.5, 0);
    expect(side.knownLevelCount()).toBe(100);
  });

  it('reports lost consumed depth once deletions reach the trimmed region', () => {
    const side = new OrderBookSide('ASK', 100);
    for (let price = 1; price <= 126; price++) side.set(price, 1);
    side.trimIfNeeded();
    expect(side.hasKnownDepth(20)).toBe(true);
    for (let price = 1; price <= 81; price++) side.set(price, 0);
    expect(side.knownLevelCount()).toBe(19);
    expect(side.hasKnownDepth(20)).toBe(false);
  });

  it('treats a truncated snapshot like a trim and an untruncated thin side as complete', () => {
    const truncated = new OrderBookSide('BID', 1_000);
    truncated.load(
      Array.from({ length: 30 }, (_, i) => ({ price: 100 - i, qty: 1 })),
      true,
    );
    expect(truncated.knownLevelCount()).toBe(29);
    expect(truncated.hasKnownDepth(20)).toBe(true);
    for (let i = 0; i < 10; i++) truncated.set(100 - i, 0);
    expect(truncated.hasKnownDepth(20)).toBe(false);

    const thin = new OrderBookSide('ASK', 1_000);
    thin.load([{ price: 101, qty: 2 }], false);
    expect(thin.hasKnownDepth(20)).toBe(true);
    expect(thin.top(20)).toEqual([{ price: 101, qty: 2 }]);
  });
});
