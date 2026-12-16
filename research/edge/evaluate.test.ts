import { describe, expect, it } from 'vitest';
import { type AggTrades } from '../data/binance-public';
import { DEFAULT_COST_MODEL } from '../lib/costs';
import { type EvalConfig, pathProfile, simulateExit, takerEntry } from './evaluate';
import { type Signal, toEpisodes } from './signal';
import { buildTape, firstCrossIndex, indexAtOrAfter, rangeHighLow } from './tape';

/** Trades every 100 ms alternating aggressor side; `priceAt(t)` sets the path. */
function syntheticTrades(
  startMs: number,
  durationMs: number,
  priceAt: (t: number) => number,
): AggTrades {
  const time: number[] = [];
  const price: number[] = [];
  const buyerMaker: number[] = [];
  let k = 0;
  for (let t = startMs; t < startMs + durationMs; t += 100) {
    // Buyer-taker prints 0.5 bp above the mid, seller-taker 0.5 bp below (a 1 bp spread).
    const mid = priceAt(t - startMs);
    const buyerIsMaker = k % 2;
    time.push(t);
    price.push(buyerIsMaker ? mid * (1 - 0.00005) : mid * (1 + 0.00005));
    buyerMaker.push(buyerIsMaker);
    k += 1;
  }
  return {
    timeMs: Float64Array.from(time),
    price: Float64Array.from(price),
    quantity: new Float32Array(time.length).fill(1),
    buyerMaker: Uint8Array.from(buyerMaker),
  };
}

const T0 = Date.UTC(2026, 8, 3, 12);
const config: EvalConfig = { latencyMs: 1000, costs: DEFAULT_COST_MODEL };

function signal(side: 'LONG' | 'SHORT', extra: Partial<Signal> = {}): Signal {
  return { id: 's1', source: 'test', symbol: 'TEST', ts: T0 + 10_000, side, ...extra };
}

describe('tape index', () => {
  it('finds crossings and ranges with the second index', () => {
    const tape = buildTape(
      'TEST',
      syntheticTrades(T0, 120_000, (t) => 100 + t / 60_000),
    );
    const from = indexAtOrAfter(tape, T0);
    const cross = firstCrossIndex(tape, from, tape.timeMs.length, 101.5, 0);
    expect(tape.timeMs[cross] - T0).toBeGreaterThanOrEqual(89_000);
    expect(tape.timeMs[cross] - T0).toBeLessThanOrEqual(90_200);
    const { high, low } = rangeHighLow(tape, 5, 1005);
    let h = -Infinity;
    let l = Infinity;
    for (let i = 5; i < 1005; i += 1) {
      h = Math.max(h, tape.price[i]);
      l = Math.min(l, tape.price[i]);
    }
    expect(high).toBe(h);
    expect(low).toBe(l);
  });
});

describe('evaluate', () => {
  const rising = buildTape(
    'TEST',
    syntheticTrades(T0, 3_700_000, (t) => 100 * (1 + t / 3.6e9)),
  );

  it('enters after latency at the aggressor side and profiles the path', () => {
    const entry = takerEntry(rising, signal('LONG'), config);
    expect(entry).toBeDefined();
    expect(entry!.timeMs).toBeGreaterThanOrEqual(T0 + 11_000);
    expect(rising.buyerMaker[entry!.index]).toBe(0);
    const profile = pathProfile(rising, 'LONG', entry!, [60_000, 600_000]);
    // 1 bp per 360 s drift → ~1.67 bp at 600 s, ±0.5 bp of half spread.
    expect(profile![1].returnBps).toBeGreaterThan(1);
    expect(profile![1].returnBps).toBeLessThan(2.5);
    expect(profile![1].mfeBps).toBeGreaterThanOrEqual(profile![1].returnBps);
  });

  it('charges spread and fees on a fixed-horizon exit', () => {
    const flat = buildTape(
      'TEST',
      syntheticTrades(T0, 600_000, () => 100),
    );
    const entry = takerEntry(flat, signal('LONG'), config)!;
    const result = simulateExit(
      flat,
      signal('LONG'),
      entry,
      { kind: 'FIXED', horizonMs: 60_000 },
      config,
    )!;
    expect(result.grossBps).toBeCloseTo(0, 6);
    expect(result.fillGrossBps).toBeCloseTo(-1, 2); // buy at ask, sell at bid
    expect(result.netBps).toBeCloseTo(-1 - 10 - 2, 2);
  });

  it('hits stop and target in a stop/target grid cell', () => {
    const down = buildTape(
      'TEST',
      syntheticTrades(T0, 600_000, (t) => 100 * (1 - t / 6e6)),
    );
    const long = signal('LONG');
    const entry = takerEntry(down, long, config)!;
    const stopped = simulateExit(
      down,
      long,
      entry,
      { kind: 'STOP_TARGET', horizonMs: 300_000, stopBps: 20, targetBps: 20 },
      config,
    )!;
    expect(stopped.exitReason).toBe('STOP');
    const short = signal('SHORT');
    const shortEntry = takerEntry(down, short, config)!;
    const won = simulateExit(
      down,
      short,
      shortEntry,
      { kind: 'STOP_TARGET', horizonMs: 300_000, stopBps: 20, targetBps: 20 },
      config,
    )!;
    expect(won.exitReason).toBe('TARGET');
    expect(won.fillGrossBps).toBeGreaterThan(18);
  });

  it('approximates the micro exit: early failure, target and structural stop', () => {
    const flat = buildTape(
      'TEST',
      syntheticTrades(T0, 600_000, () => 100),
    );
    const long = signal('LONG', { stopPrice: 99.7, targetPrice: 100.5 });
    const entry = takerEntry(flat, long, config)!;
    expect(simulateExit(flat, long, entry, { kind: 'MICRO_APPROX' }, config)!.exitReason).toBe(
      'EARLY_FAILURE',
    );
    const up = buildTape(
      'TEST',
      syntheticTrades(T0, 600_000, (t) => 100 * (1 + t / 2e6)),
    );
    const upEntry = takerEntry(up, long, config)!;
    const target = simulateExit(up, long, upEntry, { kind: 'MICRO_APPROX' }, config)!;
    expect(target.exitReason).toBe('TARGET');
    const crash = buildTape(
      'TEST',
      syntheticTrades(T0, 600_000, (t) => 100 * (1 - t / 1e7)),
    );
    const crashEntry = takerEntry(crash, long, config)!;
    const cut = simulateExit(crash, long, crashEntry, { kind: 'MICRO_APPROX' }, config)!;
    expect(cut.exitReason).toBe('EARLY_FAILURE_IMMEDIATE');
  });
});

describe('episodes', () => {
  it('chains same symbol/side signals into one episode', () => {
    const base = { source: 't', symbol: 'A', side: 'LONG' as const };
    const episodes = toEpisodes(
      [
        { ...base, id: '1', ts: 0 },
        { ...base, id: '2', ts: 60_000 },
        { ...base, id: '3', ts: 120_000 },
        { ...base, id: '4', ts: 1_000_000 },
        { ...base, id: '5', ts: 60_000, side: 'SHORT' },
      ],
      300_000,
    );
    expect(episodes.map((s) => s.id)).toEqual(['1', '5', '4']);
  });
});
