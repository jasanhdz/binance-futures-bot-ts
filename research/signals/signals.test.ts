import { describe, expect, it } from 'vitest';
import { type Kline } from '../data/binance-public';
import { aggregateKlines, findPivots, generateApproxSignals } from './MicroApproxSignals';
import {
  blackboxSignalFromRecord,
  mergeSignalSources,
  shadowSignalFromRecord,
} from './RecordedSignals';

const T = Date.UTC(2026, 8, 1);

function kline(i: number, o: number, h: number, l: number, c: number, buy = 6): Kline {
  return {
    openTimeMs: T + i * 60_000,
    open: o,
    high: h,
    low: l,
    close: c,
    volume: 10,
    takerBuyVolume: buy,
    trades: 10,
  };
}

describe('recorded signals', () => {
  it('maps shadow signals and drops fixtures', () => {
    const record = {
      decision: 'ENTRY_INTENT',
      side: 'SHORT',
      symbol: 'ETHUSDT',
      observedAtMs: 1787916005639,
      marketPrice: 2508.97,
      structuralStopPrice: 2515.96,
      destinationPrice: 2480.51,
      support: 2480.51,
      resistance: 2510.94,
      strategyVersion: '0.6.0',
      shadowSignalId: 'abc',
    };
    expect(shadowSignalFromRecord(record)).toMatchObject({
      id: 'abc',
      side: 'SHORT',
      stopPrice: 2515.96,
      targetPrice: 2480.51,
      levelPrice: 2510.94,
    });
    expect(shadowSignalFromRecord({ ...record, observedAtMs: 1_700_000 })).toBeUndefined();
    expect(shadowSignalFromRecord({ ...record, decision: 'NO_TRADE' })).toBeUndefined();
  });

  it('maps only micro-burst black-box intents', () => {
    const record = {
      decision: 'ENTRY_INTENT',
      side: 'LONG',
      symbol: 'SOLUSDT',
      evaluatedAtReceivedMs: 1788317102036,
      strategy: { strategyId: 'MICRO_BURST_V1', strategyVersion: '0.6.0' },
      structuralInvalidation: 99,
      destinationPrice: 103,
    };
    expect(blackboxSignalFromRecord(record)?.stopPrice).toBe(99);
    expect(
      blackboxSignalFromRecord({ ...record, strategy: { strategyId: 'AEGIS_TURBO' } }),
    ).toBeUndefined();
  });

  it('merges sources without double counting', () => {
    const a = { id: 'a', source: 's', symbol: 'X', side: 'LONG' as const, ts: 1_000_000 };
    const b = { ...a, id: 'b', source: 'b', ts: 1_005_000 };
    const c = { ...a, id: 'c', source: 'b', ts: 2_000_000 };
    expect(mergeSignalSources([[a], [b, c]]).map((s) => s.id)).toEqual(['a', 'c']);
  });
});

describe('approx-v1 signals', () => {
  it('aggregates to 5m and finds causal pivots', () => {
    const ones = Array.from({ length: 10 }, (_, i) => kline(i, 1, 2 + i, 0.5, 1.5));
    const fives = aggregateKlines(ones, 5);
    expect(fives).toHaveLength(2);
    expect(fives[0].high).toBe(6);
    expect(fives[1].volume).toBe(50);
    const bars = [5, 4, 3, 1, 3, 4, 5].map((low, i) => ({
      ...kline(i * 5, 10, 12, low, 11),
      openTimeMs: T + i * 300_000,
    }));
    const pivots = findPivots(bars, 3, 3);
    expect(pivots).toEqual([
      { price: 1, kind: 'LOW', barOpenMs: T + 900_000, availableMs: T + 2_100_000 },
    ]);
  });

  it('fires a LONG on a green reaction candle at support with flow and room', () => {
    // Seven 5m candles with a pivot low at 100 and a pivot high at 101.3 (bar 3), one
    // more 5m candle drifting at 100.1, then a touch-and-reclaim of 100.
    const klines: Kline[] = [];
    const lows = [100.6, 100.4, 100.2, 100.0, 100.2, 100.4, 100.6];
    const highs = [100.6, 100.7, 100.8, 101.3, 100.8, 100.7, 100.6];
    let i = 0;
    for (let bar = 0; bar < lows.length; bar += 1) {
      for (let m = 0; m < 5; m += 1) {
        const h = m === 2 ? highs[bar] : 100.5;
        const l = m === 2 ? lows[bar] : 100.45;
        klines.push(kline(i, 100.5, Math.max(h, 100.5), Math.min(l, 100.45), 100.5));
        i += 1;
      }
    }
    for (let m = 0; m < 5; m += 1) {
      klines.push(kline(i, 100.12, 100.15, 100.05, 100.1, 8));
      i += 1;
    }
    klines.push(kline(i, 100.05, 100.2, 99.95, 100.15, 8)); // touch 100, green, above
    const signals = generateApproxSignals('ETHUSDT', klines, undefined);
    expect(signals.length).toBeGreaterThanOrEqual(1);
    const long = signals.find((s) => s.side === 'LONG');
    expect(long).toBeDefined();
    expect(long!.levelPrice).toBe(100);
    expect(long!.stopPrice).toBeCloseTo(99.8);
    expect(long!.ts).toBe(T + (i + 1) * 60_000);
  });
});
