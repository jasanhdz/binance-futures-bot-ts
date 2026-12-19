import { describe, expect, it } from 'vitest';
import type { Kline } from '../data/binance-public';
import { seededRandom } from '../lib/stats';
import {
  BAR_MS,
  type BarSeries,
  EXITS_ORIGINAL,
  activeStop,
  barSeries,
  DayAggregate,
  cutCondition,
  dayBootstrapCi,
  detectFirstTriggers,
  entryCondition,
  fundingIndex,
  fundingPaidBps,
  indicators,
  measureEvent,
  originalSetupMultiplier,
  riskNotional,
  ruinMonteCarlo,
  runStrategy,
  simulateChain,
  simulateTrade,
} from './candleRun';

type Bar = [open: number, high: number, low: number, close: number, volume: number];

function series(bars: readonly Bar[], startMs = Date.UTC(2024, 0, 1)): BarSeries {
  const klines: Kline[] = bars.map(([open, high, low, close, volume], i) => ({
    openTimeMs: startMs + i * BAR_MS,
    open,
    high,
    low,
    close,
    volume,
    takerBuyVolume: 0,
    trades: 1,
  }));
  return barSeries('TESTUSDT', klines);
}

/** Slow uptrend with alternating small candles (EMA7 > EMA25 > EMA99), then `tail`. */
function uptrend(n: number, tail: readonly Bar[] = []): Bar[] {
  const bars: Bar[] = [];
  let price = 100;
  for (let i = 0; i < n; i += 1) {
    const up = i % 2 === 0;
    const next = price * (up ? 1.0008 : 0.9996);
    bars.push([price, Math.max(price, next) * 1.002, Math.min(price, next) * 0.998, next, 100]);
    price = next;
  }
  return [...bars, ...tail];
}

/** A strong green candle from `open` gaining `gain` with the given volume. */
function green(open: number, gain: number, volume: number): Bar {
  const close = open * (1 + gain);
  return [open, close * 1.0002, open * 0.9998, close, volume];
}

describe('entry rules (stacking.ts, commit 3a6dbc3)', () => {
  const base = uptrend(200);
  const last = base[base.length - 1][3];
  const run = (volumes: readonly number[]): Bar[] => {
    const bars: Bar[] = [];
    let price = last;
    for (const v of volumes) {
      const bar = green(price, 0.0012, v);
      bars.push(bar);
      price = bar[3];
    }
    return bars;
  };

  it('accepts three green candles with rising volume above 1.1x the average', () => {
    const s = series([...base, ...run([120, 130, 140])]);
    const ind = indicators(s);
    const i = s.close.length - 1;
    expect(entryCondition(s, ind, i, 3, 1, 'full')).toBe(true);
    expect(entryCondition(s, ind, i, 3, -1, 'full')).toBe(false);
  });

  it('rejects falling volume beyond the 2% tolerance and weak volume', () => {
    const falling = series([...base, ...run([140, 130, 120])]);
    expect(
      entryCondition(falling, indicators(falling), falling.close.length - 1, 3, 1, 'full'),
    ).toBe(false);
    const weak = series([...base, ...run([105, 106, 107])]);
    expect(entryCondition(weak, indicators(weak), weak.close.length - 1, 3, 1, 'full')).toBe(false);
    // the raw family ignores volume and trend filters
    expect(entryCondition(weak, indicators(weak), weak.close.length - 1, 3, 1, 'raw')).toBe(true);
  });

  it('the wick limit implies a body of at least 45% of the range', () => {
    const lastClose = base[base.length - 1][3];
    // body 40% of the range: passes the 35% body rule but fails wickiness 60% > 55%
    const bars = run([120, 130]);
    const o = bars[1][3];
    const c = o * 1.0012;
    const range = (c - o) / 0.4;
    const s = series([...base, ...bars, [o, c + range * 0.3, o - range * 0.3, c, 140]]);
    expect(lastClose).toBeGreaterThan(0);
    expect(entryCondition(s, indicators(s), s.close.length - 1, 3, 1, 'full')).toBe(false);
  });

  it('counts only the first trigger of a run in the event study', () => {
    const s = series([...base, ...run([120, 130, 140, 150]), ...uptrend(10)]);
    const triggers = detectFirstTriggers(s, indicators(s), 3, 'raw');
    const runEnd = base.length + 2;
    expect(triggers.some((t) => t.index === runEnd)).toBe(true);
    expect(triggers.some((t) => t.index === runEnd + 1)).toBe(false);
  });
});

describe('trade simulation (conservative intrabar)', () => {
  const flat = (n: number, price = 100): Bar[] =>
    Array.from({ length: n }, () => [price, price * 1.0001, price * 0.9999, price, 100]);

  it('takes the stop first when stop and target are touched in the same bar', () => {
    const s = series([...flat(130), [100, 101.5, 99.3, 100, 100], ...flat(5)]);
    const trade = simulateTrade(s, indicators(s), 130, 1, EXITS_ORIGINAL);
    expect(trade.reason).toBe('sl');
    expect(trade.exitPrice).toBeCloseTo(99.4, 8);
    expect(trade.grossBps).toBeCloseTo(-60, 6);
  });

  it('exits at the take profit (+1.1%) when only the target is touched', () => {
    const s = series([...flat(130), [100, 101.2, 99.9, 101, 100], ...flat(5, 101)]);
    const trade = simulateTrade(s, indicators(s), 130, 1, EXITS_ORIGINAL);
    expect(trade.reason).toBe('tp');
    expect(trade.grossBps).toBeCloseTo(110, 6);
  });

  it('locks +0.2% after the peak passes +0.2%, from the next bar only', () => {
    // bar 130 reaches +0.3% and then falls to -0.1% inside the same bar: no exit yet
    const s = series([
      ...flat(130),
      [100, 100.3, 99.9, 100.25, 100],
      [100.25, 100.26, 100.1, 100.15, 100],
      ...flat(5, 100.15),
    ]);
    const trade = simulateTrade(s, indicators(s), 130, 1, EXITS_ORIGINAL);
    expect(trade.reason).toBe('guard');
    expect(trade.exitIndex).toBe(131);
    expect(trade.grossBps).toBeCloseTo(20, 6);
  });

  it('trails at 70% of the peak once the peak passes +0.5%', () => {
    expect(activeStop(EXITS_ORIGINAL, 0)).toBeCloseTo(-0.006);
    expect(activeStop(EXITS_ORIGINAL, 0.003)).toBeCloseTo(0.002);
    expect(activeStop(EXITS_ORIGINAL, 0.008)).toBeCloseTo(0.0056);
    const s = series([
      ...flat(130),
      [100, 100.8, 99.95, 100.7, 100],
      [100.7, 100.75, 100.4, 100.5, 100],
      ...flat(5, 100.5),
    ]);
    const trade = simulateTrade(s, indicators(s), 130, 1, EXITS_ORIGINAL);
    expect(trade.reason).toBe('guard');
    expect(trade.grossBps).toBeCloseTo(56, 6);
  });

  it('exits at the stop when the next open gaps through it', () => {
    const s = series([
      ...flat(130),
      [100, 100.05, 99.9, 99.95, 100],
      [99, 99.1, 98.9, 99, 100],
      ...flat(3, 99),
    ]);
    const trade = simulateTrade(s, indicators(s), 130, 1, EXITS_ORIGINAL);
    expect(trade.reason).toBe('sl');
    expect(trade.exitPrice).toBe(99);
  });

  it('applies the cut rule at the close and exits at the next open', () => {
    // a strong red candle with 2x volume after entry: shouldStopLongRide fires
    const s = series([
      ...flat(130),
      [100, 100.02, 99.6, 99.62, 300],
      [99.65, 99.7, 99.6, 99.66, 100],
      ...flat(3),
    ]);
    const ind = indicators(s);
    expect(cutCondition(s, ind, 130, 1)).toBe(true);
    const trade = simulateTrade(s, ind, 130, 1, EXITS_ORIGINAL);
    expect(trade.reason).toBe('cut');
    expect(trade.exitIndex).toBe(131);
    expect(trade.exitPrice).toBe(99.65);
  });

  it('re-enters after a take profit only with a 2-candle streak and 1.5x volume', () => {
    const s = series([
      ...flat(130),
      [100, 100.6, 99.95, 100.5, 100],
      [100.5, 101.2, 100.45, 101.1, 300],
      [101.1, 101.15, 101.05, 101.1, 100],
      ...flat(5, 101.1),
    ]);
    const chain = simulateChain(s, indicators(s), 130, 1, EXITS_ORIGINAL);
    expect(chain[0].reason).toBe('tp');
    expect(chain.length).toBe(2);
    expect(chain[1].entryIndex).toBe(132);
    expect(chain[1].chainPosition).toBe(1);
  });

  it('keeps one position at a time and enters at the next open', () => {
    const s = series([...flat(140)]);
    const ind = indicators(s);
    const trades = runStrategy(s, ind, (i) => (i === 125 || i === 126 ? 1 : 0), EXITS_ORIGINAL);
    expect(trades[0].entryIndex).toBe(126);
    expect(trades.every((t) => t.entryIndex > 125)).toBe(true);
  });
});

describe('event measures, funding and sizing', () => {
  it('measures continuation and forward returns from the next open', () => {
    const s = series([
      [100, 100, 100, 100, 1],
      [100, 101, 100, 101, 1],
      [101, 102, 101, 102, 1],
      [102, 102, 100, 100.5, 1],
      [100.5, 101, 100, 101, 1],
      [101, 101, 101, 101, 1],
    ]);
    const m = measureEvent(s, 0, 1);
    expect(m.cont).toEqual([true, true, false]);
    expect(m.forwardBps[0]).toBeCloseTo(100, 6);
    expect(m.forwardBps[2]).toBeCloseTo(50, 6);
  });

  it('sums funding over (entry, exit] with the sign of the position', () => {
    const index = fundingIndex([
      { timeMs: 1000, rate: 0.0001 },
      { timeMs: 2000, rate: 0.0003 },
    ]);
    expect(fundingPaidBps(index, 1, 1000, 2000)).toBeCloseTo(3, 10);
    expect(fundingPaidBps(index, -1, 0, 2000)).toBeCloseTo(-4, 10);
    expect(fundingPaidBps(index, 1, 2000, 5000)).toBe(0);
  });

  it('sizes by risk and models the original 100x / 85% setup', () => {
    expect(riskNotional(0.01, 0.006, 14)).toBeCloseTo(1.351, 3);
    expect(originalSetupMultiplier(-74)).toBeCloseTo(1 - 0.629, 6);
    expect(originalSetupMultiplier(-200)).toBe(0);
    const ruin = ruinMonteCarlo([0.5, 1.2], 50, 500, seededRandom(1));
    expect(ruin.ruinProbability).toBeGreaterThan(0.5);
    expect(ruinMonteCarlo([1.01], 10, 10, seededRandom(1)).ruinProbability).toBe(0);
  });
});

describe('day-aggregated bootstrap', () => {
  it('estimates the pooled mean and brackets it', () => {
    const agg = new DayAggregate();
    for (let d = 1; d <= 28; d += 1) {
      const day = `2024-02-${String(d).padStart(2, '0')}`;
      agg.add(day, d % 2 === 0 ? 2 : 0);
      agg.add(day, 1);
    }
    const entries = agg.slice('2024-02-01', '2024-02-28');
    const ci = dayBootstrapCi(entries, seededRandom(1));
    expect(ci.mean).toBeCloseTo(1, 10);
    expect(ci.n).toBe(56);
    expect(ci.low).toBeLessThan(1);
    expect(ci.high).toBeGreaterThan(1);
    const diff = dayBootstrapCi(entries, seededRandom(1), { b: entries });
    expect(diff.mean).toBeCloseTo(0, 10);
    expect(agg.slice('2024-02-10', '2024-02-11')).toHaveLength(2);
  });
});
