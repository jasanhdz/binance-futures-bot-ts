import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type ArchiveRef,
  type FetchLike,
  archiveUrl,
  localArchivePath,
  sha256Hex,
} from '../data/binance-public';
import { makeZip } from '../data/zipFixture';
import { loadHourlyKlines } from '../backtest/bars';
import {
  addMonths,
  dailyRefs,
  downloadMonitorData,
  lastCompleteMonth,
  missingForMonth,
  postStudyMonths,
  resolveAsOf,
} from './monitorData';

const KLINE_HEADER =
  'open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore';

function klinesCsv(day: string): string {
  const start = Date.parse(`${day}T00:00:00Z`);
  const rows = Array.from({ length: 24 }, (_, h) => {
    const t = start + h * 3_600_000;
    return `${t},100,101,99,100.5,10,${t + 3_599_999},1000,5,5,500,0`;
  });
  return [KLINE_HEADER, ...rows].join('\n');
}

const FUNDING_CSV = 'calc_time,funding_interval_hours,last_funding_rate\n1796083200000,8,0.0001';

/** Fake data.binance.vision serving `files` (zip contents by ref) with checksums. */
function fakeServer(files: Map<string, string>, calls: string[]): FetchLike {
  const bodies = new Map<string, Buffer | string>();
  for (const [url, csv] of files) {
    const zip = makeZip('x.csv', csv);
    bodies.set(url, zip);
    bodies.set(`${url}.CHECKSUM`, `${sha256Hex(zip)}  x.zip`);
  }
  return (url: string) => {
    calls.push(url);
    const body = bodies.get(url);
    const buffer = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
    return Promise.resolve({
      ok: body !== undefined,
      status: body === undefined ? 404 : 200,
      arrayBuffer: () =>
        Promise.resolve(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length)),
      text: () => Promise.resolve(buffer.toString('utf8')),
    });
  };
}

const funding = (period: string): ArchiveRef => ({
  kind: 'fundingRate',
  symbol: 'BTCUSDT',
  period,
});

describe('months', () => {
  it('computes the last complete month and post-study months', () => {
    expect(lastCompleteMonth(new Date('2027-01-03T07:17:00Z'))).toBe('2026-12');
    expect(lastCompleteMonth(new Date('2026-12-17T00:00:00Z'))).toBe('2026-11');
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(postStudyMonths('2026-11')).toEqual([]);
    expect(postStudyMonths('2027-02')).toEqual(['2026-12', '2027-01', '2027-02']);
  });
});

describe('resolveAsOf', () => {
  const now = new Date('2027-02-03T07:17:00Z');

  it('defaults to the last complete month and steps back while it is not published', () => {
    expect(resolveAsOf({ requested: undefined, now, isComplete: () => true })).toEqual({
      asOf: '2027-01',
    });
    expect(resolveAsOf({ requested: undefined, now, isComplete: (m) => m <= '2026-12' })).toEqual({
      asOf: '2026-12',
      steppedBackFrom: '2027-01',
    });
    expect(() =>
      resolveAsOf({ requested: undefined, now: new Date('2027-06-03'), isComplete: () => false }),
    ).toThrow(/no complete month/);
  });

  it('rejects an explicit month that is invalid, incomplete or in the future', () => {
    expect(resolveAsOf({ requested: '2026-11', now, isComplete: () => false })).toEqual({
      asOf: '2026-11',
    });
    expect(() => resolveAsOf({ requested: '2026-13', now, isComplete: () => true })).toThrow();
    expect(() => resolveAsOf({ requested: '2026-10', now, isComplete: () => true })).toThrow();
    expect(() => resolveAsOf({ requested: '2027-02', now, isComplete: () => true })).toThrow();
    expect(() => resolveAsOf({ requested: '2027-01', now, isComplete: () => false })).toThrow(
      /incomplete/,
    );
  });
});

describe('downloadMonitorData', () => {
  it('falls back to daily klines when the monthly archive is not published yet', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'monitor-'));
    const files = new Map<string, string>();
    files.set(archiveUrl(funding('2026-12')), FUNDING_CSV);
    for (const ref of dailyRefs('BTCUSDT', '2026-12'))
      files.set(archiveUrl(ref), klinesCsv(ref.period));
    // A stale "missing" marker from an earlier run must not block the monthly retry.
    const monthlyRef: ArchiveRef = {
      kind: 'klines',
      symbol: 'BTCUSDT',
      period: '2026-12',
      interval: '1h',
      cadence: 'monthly',
    };
    const marker = `${localArchivePath(cacheDir, monthlyRef)}.missing`;
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, 'old 404\n');
    const calls: string[] = [];
    const summary = await downloadMonitorData({
      cacheDir,
      symbols: ['BTCUSDT'],
      fromMonth: '2026-12',
      asOf: '2026-12',
      fetchImpl: fakeServer(files, calls),
    });
    expect(calls).toContain(archiveUrl(monthlyRef));
    expect(summary.dailyFallbackMonths).toEqual(['2026-12']);
    expect(summary.downloaded).toBe(32);
    expect(summary.failed).toEqual([]);
    expect(missingForMonth(cacheDir, ['BTCUSDT'], '2026-12')).toEqual([]);
    const bars = loadHourlyKlines(cacheDir, 'BTCUSDT', '2026-12-01', '2026-12-31', 'futures-um', {
      dailyFallback: true,
    });
    expect(bars).toHaveLength(31 * 24);
    expect(loadHourlyKlines(cacheDir, 'BTCUSDT', '2026-12-01', '2026-12-31')).toHaveLength(0);
  });

  it('reports a month without funding as incomplete', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'monitor-'));
    const files = new Map<string, string>();
    for (const ref of dailyRefs('BTCUSDT', '2027-01'))
      files.set(archiveUrl(ref), klinesCsv(ref.period));
    await downloadMonitorData({
      cacheDir,
      symbols: ['BTCUSDT'],
      fromMonth: '2027-01',
      asOf: '2027-01',
      fetchImpl: fakeServer(files, []),
    });
    expect(missingForMonth(cacheDir, ['BTCUSDT'], '2027-01')).toEqual([
      'BTCUSDT fundingRate 2027-01',
    ]);
    expect(existsSync(`${localArchivePath(cacheDir, funding('2027-01'))}.missing`)).toBe(true);
  });
});
