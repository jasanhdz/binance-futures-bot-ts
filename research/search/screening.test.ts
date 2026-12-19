import { describe, expect, it } from 'vitest';
import { seededRandom } from '../lib/stats';
import { main } from './BroadSearchScreenCli';
import { CachedDataset, InMemoryDataset } from './dataset';
import {
  type Cell,
  type CellStats,
  IS_END_MS,
  IS_FROM_MS,
  type Trade,
  applyGate,
  assertInSample,
  cellStats,
  inSampleMonths,
  legTrade,
  matchedControls,
} from './screening';
import {
  DAY_MS,
  HOUR_MS,
  type RawBar,
  indexAt,
  resampleSeries,
  seriesFromBars,
  utcHour,
} from './series';

describe('in-sample enforcement', () => {
  it('accepts the in-sample window and sub-windows', () => {
    expect(assertInSample('2020-01-01', '2023-12-31').endMs).toBe(IS_END_MS);
    expect(() => assertInSample('2021-03-01', '2022-06-30')).not.toThrow();
  });

  it('refuses any out-of-sample date', () => {
    expect(() => assertInSample('2020-01-01', '2024-01-01')).toThrow(/in-sample only/);
    expect(() => assertInSample('2024-01-01', '2026-11-30')).toThrow(/in-sample only/);
    expect(() => assertInSample('2019-12-31', '2023-12-31')).toThrow(/in-sample only/);
    expect(() => assertInSample('2020-01-01', '2023-13-01')).toThrow();
  });

  it('never lists a month after 2023-12', () => {
    const months = inSampleMonths(IS_FROM_MS, IS_END_MS);
    expect(months[0]).toBe('2020-01');
    expect(months[months.length - 1]).toBe('2023-12');
    expect(months).toHaveLength(48);
    expect(() => inSampleMonths(IS_FROM_MS, IS_END_MS + DAY_MS)).toThrow();
  });

  it('the cached dataset refuses data past the in-sample end', () => {
    expect(
      () => new CachedDataset('/nonexistent', ['BTCUSDT'], IS_FROM_MS, IS_END_MS + 1),
    ).toThrow();
  });

  it('the CLI refuses out-of-sample dates before reading anything', () => {
    expect(() => main(['--to', '2024-06-30', '--cache-dir', '/nonexistent'])).toThrow(
      /in-sample only/,
    );
    expect(() => main(['--from', '2024-01-01', '--to', '2026-11-30'])).toThrow(/in-sample only/);
  });

  it('the CLI help is offline', () => {
    expect(main(['--help'])).toBe(0);
  });
});

const START = Date.parse('2021-01-04T00:00:00Z');

function hourly(symbol: string, hours: number, seed: number) {
  const random = seededRandom(seed);
  const bars: RawBar[] = [];
  let p = 100;
  for (let i = 0; i < hours; i += 1) {
    const close = p * (1 + (random() - 0.5) * 0.01);
    bars.push({
      openTimeMs: START + i * HOUR_MS,
      open: p,
      high: Math.max(p, close) * 1.001,
      low: Math.min(p, close) * 0.999,
      close,
      volume: 1,
    });
    p = close;
  }
  return seriesFromBars(symbol, HOUR_MS, bars);
}

describe('series helpers', () => {
  it('resample emits only complete UTC buckets', () => {
    const s = hourly('X', 30, 1); // 1 complete day + 6 hours
    const daily = resampleSeries(s, DAY_MS);
    expect(daily.t.length).toBe(1);
    expect(daily.o[0]).toBe(s.o[0]);
    expect(daily.c[0]).toBe(s.c[23]);
  });

  it('legTrade prices entry and exit at bar opens', () => {
    const s = hourly('X', 10, 2);
    const trade = legTrade(s, -1, 1, 4);
    expect(trade.grossBps).toBeCloseTo(-(s.o[4] / s.o[1] - 1) * 10_000, 9);
    expect(trade.exitMs - trade.entryMs).toBe(3 * HOUR_MS);
  });
});

describe('matchedControls', () => {
  const s = hourly('X', 24 * 60, 3);
  const data = new InMemoryDataset({ bars: { '1h': { X: s } } }, ['X'], START + 60 * DAY_MS);
  const trades: Trade[] = [5, 30, 200, 777].map((i) => legTrade(s, i % 2 === 0 ? 1 : -1, i, i + 3));

  it('keeps symbol, side, holding and (when asked) the UTC hour', () => {
    const controls = matchedControls(data, trades, '1h', true, seededRandom(9));
    expect(controls).toHaveLength(trades.length);
    controls.forEach((c, k) => {
      expect(c.symbol).toBe('X');
      expect(c.side).toBe(trades[k].side);
      expect(c.exitMs - c.entryMs).toBe(trades[k].exitMs - trades[k].entryMs);
      expect(utcHour(c.entryMs)).toBe(utcHour(trades[k].entryMs));
      expect(indexAt(s, c.entryMs)).toBeGreaterThanOrEqual(0);
    });
  });

  it('is deterministic for a seed and varies across seeds', () => {
    const a = matchedControls(data, trades, '1h', false, seededRandom(1));
    const b = matchedControls(data, trades, '1h', false, seededRandom(1));
    const c = matchedControls(data, trades, '1h', false, seededRandom(2));
    expect(a).toEqual(b);
    expect(a.map((t) => t.entryMs)).not.toEqual(c.map((t) => t.entryMs));
  });
});

function stats(overrides: Partial<CellStats>): CellStats {
  return {
    id: 'x',
    family: 'F0',
    description: '',
    trades: 1000,
    blocks: 500,
    meanBps: 30,
    ciLow: 20,
    ciHigh: 40,
    z: 5,
    pOneSided: 1e-6,
    controlP95: 5,
    controlPercentile: 1,
    costBps: 14,
    avgTurnover: 1,
    costMultiple: 30 / 14,
    yearMeans: {},
    yearTrades: {},
    positiveYears: 4,
    meanHoldingHours: 1,
    ...overrides,
  };
}

describe('applyGate', () => {
  it('passes only when (a)-(d) all hold', () => {
    const [ok, lowP, controls, cost, years] = applyGate(
      [
        stats({ id: 'ok' }),
        stats({ id: 'p', pOneSided: 0.01 }),
        stats({ id: 'b', controlPercentile: 0.9 }),
        stats({ id: 'c', meanBps: 20 }),
        stats({ id: 'd', positiveYears: 1 }),
      ],
      57,
    );
    expect(ok.pass).toBe(true);
    // 0.01 is significant alone but not after Holm over 57 cells.
    expect(lowP.passA).toBe(false);
    expect(lowP.pHolm).toBeCloseTo(0.01 * 53, 9); // rank 5 of 57
    expect(controls.passB).toBe(false);
    expect(cost.passC).toBe(false);
    expect(years.passD).toBe(false);
    expect([lowP, controls, cost, years].every((r) => !r.pass)).toBe(true);
  });

  it('pads missing declared cells with p = 1 and refuses extra cells', () => {
    const [only] = applyGate([stats({ pOneSided: 0.001 })], 57);
    expect(only.pHolm).toBeCloseTo(0.057, 9);
    expect(() => applyGate([stats({}), stats({})], 1)).toThrow();
  });

  it('a negative mean never passes (a) even with a tiny p', () => {
    const [r] = applyGate([stats({ meanBps: -5, pOneSided: 1e-9 })], 57);
    expect(r.passA).toBe(false);
  });
});

describe('cellStats', () => {
  it('counts positive years with at least 10 trades and scales cost with turnover', () => {
    const trades: Trade[] = [];
    for (let i = 0; i < 12; i += 1) {
      const entry = Date.parse('2020-03-01T00:00:00Z') + i * DAY_MS;
      trades.push({ symbol: 'X', side: 1, entryMs: entry, exitMs: entry + HOUR_MS, grossBps: 10 });
    }
    for (let i = 0; i < 5; i += 1) {
      const entry = Date.parse('2021-03-01T00:00:00Z') + i * DAY_MS;
      trades.push({ symbol: 'X', side: 1, entryMs: entry, exitMs: entry + HOUR_MS, grossBps: 50 });
    }
    const cell = {
      id: 'x',
      family: 'F11',
      description: '',
      roundTripBps: 14,
      blockDays: 7,
      costScalesWithTurnover: true,
      control: { kind: 'matched', interval: '1h', matchHour: true },
      run: () => ({ trades }),
    } as Cell;
    const s = cellStats(cell, { trades, avgTurnover: 0.25 }, [0, 1, 2]);
    expect(s.positiveYears).toBe(1); // 2021 has only 5 trades
    expect(s.costBps).toBeCloseTo(3.5, 12);
    expect(s.controlPercentile).toBe(1);
  });
});
