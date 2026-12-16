import { describe, expect, it } from 'vitest';
import { seededRandom } from '../lib/stats';
import { controlsFor, geometryAsBps } from './baselines';
import { makerOrder, simulateMakerFill } from './maker';
import { parseSimpleCsv } from './ReturnsCsvCli';
import { fmt, mdTable, parseDuration, toCsv } from './runner';
import { type Signal } from './signal';
import { buildTape } from './tape';

const T0 = Date.UTC(2026, 8, 3, 12);
const signal: Signal = {
  id: 'sig',
  source: 'test',
  symbol: 'ETHUSDT',
  ts: T0 + 1_234_000,
  side: 'LONG',
  entryRef: 100,
  stopPrice: 99.7,
  targetPrice: 100.6,
  levelPrice: 99.9,
};

describe('baseline controls', () => {
  it('builds both sides for RANDOM_SIDE with relative geometry', () => {
    const controls = controlsFor(signal, 'RANDOM_SIDE', { random: seededRandom(1) });
    expect(controls.map((c) => c.side)).toEqual(['LONG', 'SHORT']);
    expect(controls[0].stopPrice).toBeUndefined();
    expect(controls[0].stopBps).toBeCloseTo(30);
    expect(controls[1].targetBps).toBeCloseTo(60);
    expect(geometryAsBps({ ...signal, entryRef: undefined })).toEqual({});
  });

  it('shifts timestamps and keeps the side for TIME_SHIFT', () => {
    const controls = controlsFor(signal, 'TIME_SHIFT', {
      random: seededRandom(1),
      shiftsMs: [-60_000, 60_000],
    });
    expect(controls.map((c) => c.ts - signal.ts)).toEqual([-60_000, 60_000]);
    expect(controls.every((c) => c.side === 'LONG')).toBe(true);
  });

  it('draws RANDOM_TIME inside the same UTC hour on days with data', () => {
    const controls = controlsFor(signal, 'RANDOM_TIME', {
      random: seededRandom(5),
      draws: 20,
      days: ['2026-09-10', '2026-09-11'],
    });
    expect(controls).toHaveLength(20);
    for (const control of controls) {
      expect(new Date(control.ts).getUTCHours()).toBe(new Date(signal.ts).getUTCHours());
      expect(['2026-09-10', '2026-09-11']).toContain(
        new Date(control.ts).toISOString().slice(0, 10),
      );
    }
    expect(controlsFor(signal, 'RANDOM_TIME', { random: seededRandom(1) })).toEqual([]);
  });
});

describe('maker simulation', () => {
  // bid prints (buyerMaker=1) at 100, ask prints at 100.01, then a dip to 99.98 at +20 s.
  const times: number[] = [];
  const prices: number[] = [];
  const makers: number[] = [];
  for (let t = 0; t < 60_000; t += 500) {
    const bidSide = (t / 500) % 2 === 0;
    times.push(signal.ts + t);
    makers.push(bidSide ? 1 : 0);
    prices.push(t === 20_000 ? 99.98 : bidSide ? 100 : 100.01);
  }
  const tape = buildTape('ETHUSDT', {
    timeMs: Float64Array.from(times),
    price: Float64Array.from(prices),
    quantity: new Float32Array(times.length).fill(1),
    buyerMaker: Uint8Array.from(makers),
  });

  it('rests at the bid and fills strictly through only on the dip', () => {
    const order = makerOrder(tape, signal, 1000, 'TOUCH_PRICE')!;
    expect(order.limitPrice).toBe(100);
    expect(simulateMakerFill(tape, signal, order, 10_000, 'STRICT')).toBeUndefined();
    const strict = simulateMakerFill(tape, signal, order, 30_000, 'STRICT')!;
    expect(strict.timeMs).toBe(signal.ts + 20_000);
    const touch = simulateMakerFill(tape, signal, order, 30_000, 'TOUCH')!;
    expect(touch.timeMs).toBeLessThan(strict.timeMs);
  });

  it('rejects marketable LEVEL orders and needs a level', () => {
    expect(makerOrder(tape, signal, 1000, 'LEVEL')?.limitPrice).toBe(99.9);
    expect(makerOrder(tape, { ...signal, levelPrice: 100.5 }, 1000, 'LEVEL')).toBeUndefined();
    expect(makerOrder(tape, { ...signal, levelPrice: undefined }, 1000, 'LEVEL')).toBeUndefined();
  });
});

describe('runner helpers', () => {
  it('parses durations and formats output', () => {
    expect(parseDuration('500ms')).toBe(500);
    expect(parseDuration('15s')).toBe(15_000);
    expect(parseDuration('60m')).toBe(3_600_000);
    expect(() => parseDuration('soon')).toThrow();
    expect(fmt(Number.NaN)).toBe('n/a');
    expect(fmt(Number.POSITIVE_INFINITY)).toBe('∞');
    expect(mdTable(['a', 'b'], [['1', '2']])).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
    expect(toCsv([{ a: 1, b: 'x,y' }])).toBe('a,b\n1,"x,y"\n');
  });

  it('parses a simple returns CSV into records', () => {
    expect(parseSimpleCsv('a,b\n1,x\n2,y\n')).toEqual([
      { a: '1', b: 'x' },
      { a: '2', b: 'y' },
    ]);
  });
});
