import { describe, expect, it } from 'vitest';
import { seededRandom } from '../lib/stats';
import { type InMemoryData, InMemoryDataset } from './dataset';
import {
  ALTS,
  CELLS,
  DECLARED_CELLS,
  F14_SYMBOLS,
  U12,
  adx,
  scanFixed,
  trailingMedian,
} from './families';
import { type Cell, type Trade, controlMeans } from './screening';
import { DAY_MS, HOUR_MS, MINUTE_MS, type RawBar, type Series, seriesFromBars } from './series';

const START = Date.parse('2020-01-01T00:00:00Z');

function gaussian(random: () => number): number {
  const u = Math.max(1e-12, random());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

/** Random walk with jumps, long wicks, volume spikes and a few missing bars. */
function synthetic(symbol: string, intervalMs: number, bars: number, seed: number): Series {
  const random = seededRandom(seed);
  const vol = 0.004 * Math.sqrt(intervalMs / HOUR_MS) + 0.0005;
  const out: RawBar[] = [];
  let price = 100 + seed;
  for (let i = 0; i < bars; i += 1) {
    const jump = random() < 0.01 ? 6 : 1;
    const r = gaussian(random) * vol * jump;
    const open = price;
    const close = open * Math.exp(r);
    const wick = random() < 0.02 ? 4 : 0.5;
    const high = Math.max(open, close) * Math.exp(Math.abs(gaussian(random)) * vol * wick);
    const low = Math.min(open, close) * Math.exp(-Math.abs(gaussian(random)) * vol * wick);
    const volume = Math.exp(gaussian(random) * 0.5) * (random() < 0.02 ? 8 : 1) * 1000;
    price = close;
    if (random() < 0.001) continue; // hole in the data
    out.push({ openTimeMs: START + i * intervalMs, open, high, low, close, volume });
  }
  return seriesFromBars(symbol, intervalMs, out);
}

function syntheticDataset(): InMemoryDataset {
  const hourBars = 440 * 24;
  const h1: Record<string, Series> = {};
  const m5: Record<string, Series> = {};
  const m1: Record<string, Series> = {};
  const premium: Record<string, Series> = {};
  const funding: Record<string, { timeMs: number; rate: number }[]> = {};
  U12.forEach((symbol, k) => {
    h1[symbol] = synthetic(symbol, HOUR_MS, hourBars, 100 + k);
    m5[symbol] = synthetic(symbol, 5 * MINUTE_MS, 6 * 288, 200 + k);
    const random = seededRandom(300 + k);
    const p: RawBar[] = [];
    let x = 0;
    for (let i = 0; i < hourBars; i += 1) {
      x = 0.9 * x + gaussian(random) * 0.0002 * (random() < 0.02 ? 5 : 1);
      p.push({ openTimeMs: START + i * HOUR_MS, open: x, high: x, low: x, close: x, volume: 0 });
    }
    premium[symbol] = seriesFromBars(symbol, HOUR_MS, p, { allowNonPositive: true });
    funding[symbol] = [];
    for (let i = 0; i < 440 * 3; i += 1)
      funding[symbol].push({ timeMs: START + i * 8 * HOUR_MS, rate: random() * 0.0006 - 0.0002 });
  });
  F14_SYMBOLS.forEach((symbol, k) => {
    m1[symbol] = synthetic(symbol, MINUTE_MS, 3 * 1440, 400 + k);
  });
  return new InMemoryDataset(
    { bars: { '1h': h1, '5m': m5, '1m': m1 }, premium, funding },
    U12,
    START + 440 * DAY_MS,
  );
}

const key = (t: Trade): string =>
  `${t.symbol}|${t.side}|${t.entryMs}|${t.exitMs}|${t.grossBps.toFixed(9)}`;

/** Cut point per family: inside the data of the interval the family trades on. */
function cutFor(cell: Cell): number {
  if (cell.family === 'F5') return START + 4 * DAY_MS;
  if (cell.family === 'F14') return START + 2 * DAY_MS;
  return START + 410 * DAY_MS;
}

function invariant(
  cell: Cell,
  full: InMemoryDataset,
  cut: number,
): { before: number; ok: boolean } {
  const fullTrades = cell
    .run(full)
    .trades.filter((t) => t.exitMs < cut)
    .map(key)
    .sort();
  const truncated = cell.run(full.truncate(cut)).trades.map(key).sort();
  return {
    before: fullTrades.length,
    ok: JSON.stringify(fullTrades) === JSON.stringify(truncated),
  };
}

describe('declared grid', () => {
  it('has the 57 pre-registered cells with unique ids', () => {
    expect(CELLS).toHaveLength(DECLARED_CELLS);
    expect(new Set(CELLS.map((c) => c.id)).size).toBe(DECLARED_CELLS);
    const perFamily: Record<string, number> = {};
    for (const c of CELLS) perFamily[c.family] = (perFamily[c.family] ?? 0) + 1;
    expect(perFamily).toEqual({
      F1: 4,
      F2: 4,
      F3: 3,
      F4: 4,
      F5: 4,
      F6: 4,
      F7: 4,
      F8: 4,
      F9: 4,
      F10: 2,
      F11: 4,
      F12: 4,
      F13: 4,
      F14: 4,
      F15: 4,
    });
    expect(ALTS).toHaveLength(11);
  });

  it('uses the pre-registered taker costs', () => {
    for (const c of CELLS) {
      const short = c.family === 'F5' || c.family === 'F14';
      expect(c.roundTripBps).toBe(short ? 16 : 14);
      expect(c.makerRoundTripBps).toBe(short ? 10 : undefined);
    }
  });
});

describe('no look-ahead (truncation invariance)', () => {
  const data = syntheticDataset();
  for (const cell of CELLS) {
    it(`${cell.id}: trades closed before the cut do not depend on later data`, () => {
      const { before, ok } = invariant(cell, data, cutFor(cell));
      expect(before).toBeGreaterThan(0);
      expect(ok).toBe(true);
    });
  }
});

/**
 * Replaces every bar opening at or after `from − interval` (and funding after it) with an
 * unrelated random walk. Decisions behind trades entering before `from` only use bars
 * that closed by `from − interval`, so their (symbol, side, entry) must not change.
 */
function perturbAfter(data: InMemoryDataset, from: number, seed: number): InMemoryDataset {
  const random = seededRandom(seed);
  const redo = (s: Series, allowNonPositive = false): Series => {
    const bars: RawBar[] = [];
    let price = 50 + random() * 100;
    for (let i = 0; i < s.t.length; i += 1) {
      if (s.t[i] < from - s.intervalMs) {
        bars.push({
          openTimeMs: s.t[i],
          open: s.o[i],
          high: s.h[i],
          low: s.l[i],
          close: s.c[i],
          volume: s.v[i],
        });
        continue;
      }
      const close = price * Math.exp(gaussian(random) * 0.02);
      bars.push({
        openTimeMs: s.t[i],
        open: price,
        high: Math.max(price, close) * 1.01,
        low: Math.min(price, close) * 0.99,
        close,
        volume: random() * 5000,
      });
      price = close;
    }
    return seriesFromBars(s.symbol, s.intervalMs, bars, { allowNonPositive });
  };
  const map = (record: Record<string, Series> | undefined, allow = false) =>
    record
      ? Object.fromEntries(Object.entries(record).map(([k, s]) => [k, redo(s, allow)]))
      : undefined;
  const source = data.data;
  const bars: InMemoryData['bars'] = {};
  for (const interval of ['1m', '5m', '1h'] as const) {
    const record = map(source.bars[interval]);
    if (record) bars[interval] = record;
  }
  const funding = Object.fromEntries(
    Object.entries(source.funding ?? {}).map(([k, events]) => [
      k,
      events.map((e) =>
        e.timeMs < from - HOUR_MS ? e : { ...e, rate: random() * 0.001 - 0.0005 },
      ),
    ]),
  );
  return new InMemoryDataset(
    { bars, premium: map(source.premium, true) ?? {}, funding },
    data.symbols,
    data.endMs,
  );
}

const decisionKey = (t: Trade): string => `${t.symbol}|${t.side}|${t.entryMs}`;

function decisionsUnchanged(
  cell: Cell,
  data: InMemoryDataset,
  from: number,
): { n: number; ok: boolean } {
  const before = cell
    .run(data)
    .trades.filter((t) => t.entryMs < from)
    .map(decisionKey)
    .sort();
  const after = cell
    .run(perturbAfter(data, from, 77))
    .trades.filter((t) => t.entryMs < from)
    .map(decisionKey)
    .sort();
  return { n: before.length, ok: JSON.stringify(before) === JSON.stringify(after) };
}

function perturbPoints(cell: Cell): number[] {
  if (cell.family === 'F5') return [2, 3, 5].map((d) => START + d * DAY_MS);
  if (cell.family === 'F14') return [1, 2].map((d) => START + d * DAY_MS);
  return [380, 400, 425].map((d) => START + d * DAY_MS);
}

describe('no look-ahead (future data replaced)', () => {
  const data = syntheticDataset();
  for (const cell of CELLS) {
    it(`${cell.id}: decisions before a point ignore everything after it`, () => {
      let total = 0;
      for (const from of perturbPoints(cell)) {
        const { n, ok } = decisionsUnchanged(cell, data, from);
        total += n;
        expect(ok).toBe(true);
      }
      expect(total).toBeGreaterThan(0);
    });
  }

  it('catches a rule that peeks at the next bar', () => {
    const peeking: Cell = {
      ...CELLS[0],
      id: 'peek',
      run: (d) => {
        const s = d.bars('BTCUSDT', '1h');
        if (!s) return { trades: [] };
        return {
          trades: scanFixed(s, 2, (i) => (i + 1 < s.c.length && s.c[i + 1] > s.c[i] ? 1 : 0)),
        };
      },
    };
    const points = [380, 390, 400, 410, 420].map((d) => START + d * DAY_MS);
    expect(points.some((from) => !decisionsUnchanged(peeking, data, from).ok)).toBe(true);
  });
});

describe('matched random controls', () => {
  const data = syntheticDataset();

  it('are deterministic per seed and differ across seeds', () => {
    for (const id of ['F3-or2', 'F6-N72-z2', 'F11-L30-iv', 'F5-z2-H3', 'F1-hod-L180']) {
      const cell = CELLS.find((c) => c.id === id);
      if (!cell) throw new Error(id);
      const run = cell.run(data);
      const a = controlMeans(data, cell, run, 5);
      const b = controlMeans(data, cell, run, 5);
      expect(a).toEqual(b);
      expect(new Set(a.map((x) => x.toFixed(9))).size).toBeGreaterThan(1);
    }
  });
});

describe('helpers', () => {
  it('trailingMedian uses only the previous window', () => {
    const values = Float64Array.from([5, 1, 3, 100, 2, 7]);
    const med = trailingMedian(values, 3);
    expect(Number.isNaN(med[2])).toBe(true);
    expect(med[3]).toBe(3); // median of 5, 1, 3
    expect(med[4]).toBe(3); // 1, 3, 100
    expect(med[5]).toBe(3); // 3, 100, 2
  });

  it('adx is high in a steady trend and defined after 2·period bars', () => {
    const bars: RawBar[] = [];
    for (let i = 0; i < 60; i += 1)
      bars.push({
        openTimeMs: START + i * HOUR_MS,
        open: 100 + i,
        high: 101.5 + i,
        low: 99.5 + i,
        close: 101 + i,
        volume: 1,
      });
    const a = adx(seriesFromBars('X', HOUR_MS, bars), 14);
    expect(Number.isNaN(a[26])).toBe(true);
    expect(a[27]).toBeGreaterThan(50);
  });
});
