import { describe, expect, it, vi } from 'vitest';
import { SynchronizedOrderBook } from './SynchronizedOrderBook';

type Level = [number, number];

function harness(maxLevelsPerSide: number, snapshotLevels: number) {
  let emit: ((event: any) => void) | undefined;
  const warn = vi.fn();
  let now = 1_700_000_000_000;
  const clock = { now: () => now };
  const reference = { bids: new Map<number, number>(), asks: new Map<number, number>() };
  for (let i = 1; i <= snapshotLevels; i++) {
    reference.bids.set(10_000 - i, 1);
    reference.asks.set(10_000 + i, 1);
  }
  const wire = (levels: Iterable<Level>) =>
    [...levels].map(([tick, qty]) => [String(tick / 100), String(qty)] as [string, string]);
  const book = new SynchronizedOrderBook('ETHUSDT', {
    snapshotSource: {
      getSnapshot: vi.fn(async () => ({
        lastUpdateId: 100,
        bids: wire(reference.bids),
        asks: wire(reference.asks),
        receivedAtMs: now,
      })),
    },
    diffSource: {
      onDiff: vi.fn((_symbol, callback) => {
        emit = callback;
        return () => {
          emit = undefined;
        };
      }),
    },
    logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
    clock,
    maxLevelsPerSide,
  });
  let lastU = 100;
  const send = (bids: Level[], asks: Level[]) => {
    now += 100;
    emit?.({
      U: lastU === 100 ? 100 : lastU + 1,
      u: lastU + 1,
      pu: lastU,
      bids: wire(bids),
      asks: wire(asks),
      E: now,
      T: now,
      receivedAtMs: now,
    });
    lastU++;
  };
  return { book, send, reference, warn };
}

const top = (book: Map<number, number>, descending: boolean) =>
  [...book]
    .sort((a, b) => (descending ? b[0] - a[0] : a[0] - b[0]))
    .slice(0, 20)
    .map(([tick, qty]) => ({ price: tick / 100, qty }));

describe('bounded synchronized order book', () => {
  it('rejects a level bound without headroom over the consumed depth', () => {
    expect(() => harness(50, 10)).toThrow(/maxLevelsPerSide/);
  });

  it('serves the same consumed depth as an unbounded reference under random diffs', async () => {
    const { book, send, reference } = harness(100, 300);
    book.start();
    send([], []);
    await vi.waitFor(() => expect(book.getHealth()).toBe('HEALTHY'));
    let state = 42;
    const random = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
    for (let step = 0; step < 3_000; step++) {
      const bids: Level[] = [];
      const asks: Level[] = [];
      for (let change = 0; change < 8; change++) {
        const isBid = random() < 0.5;
        const distance =
          random() < 0.8 ? 1 + Math.floor(random() * 25) : 1 + Math.floor(random() * 400);
        const tick = isBid ? 10_000 - distance : 10_000 + distance;
        const target = isBid ? reference.bids : reference.asks;
        // Never delete the touch so the reference book stays uncrossed and non-empty.
        const qty = distance > 1 && random() < 0.3 ? 0 : Math.round(random() * 100) / 10 + 0.1;
        if (qty === 0) target.delete(tick);
        else target.set(tick, qty);
        (isBid ? bids : asks).push([tick, qty]);
      }
      send(bids, asks);
      expect(book.getHealth()).toBe('HEALTHY');
      const levels = book.getLevelCounts();
      expect(Math.max(levels.bids, levels.asks)).toBeLessThanOrEqual(125);
      const snapshot = book.getSnapshot()!;
      expect(snapshot.bidDepth).toEqual(top(reference.bids, true));
      expect(snapshot.askDepth).toEqual(top(reference.asks, false));
      expect(book.getState().bids).toEqual(snapshot.bidDepth);
    }
    book.stop();
  });

  it('resynchronizes instead of serving depth that reaches trimmed levels', async () => {
    const { book, send, warn } = harness(100, 300);
    book.start();
    send([], []);
    await vi.waitFor(() => expect(book.getHealth()).toBe('HEALTHY'));
    // The 300-level snapshot was cut to 100 levels per side on load.
    expect(book.getLevelCounts()).toEqual({ bids: 100, asks: 100 });
    // Sweep the asks down to fewer than 20 known levels.
    send(
      [],
      Array.from({ length: 85 }, (_, i) => [10_001 + i, 0] as Level),
    );
    expect(book.getHealth()).toBe('UNSYNCED');
    expect(warn).toHaveBeenCalledWith(
      'market_data_order_book_desynchronized',
      expect.objectContaining({ reason: 'consumed depth reached trimmed price levels' }),
    );
    book.stop();
  });
});
