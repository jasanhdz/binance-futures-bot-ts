import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  archivePath,
  archiveUrl,
  dayRange,
  decodeAggTrades,
  downloadArchive,
  encodeAggTrades,
  type FetchLike,
  loadAggTradesDay,
  localArchivePath,
  monthRange,
  parseAggTradesCsv,
  parseChecksumFile,
  parseFundingRateCsv,
  parseKlinesCsv,
  sha256Hex,
} from './binance-public';
import { readZipEntries } from './zip';

/** Builds a one-entry zip (deflate) the way data.binance.vision publishes them. */
function makeZip(name: string, content: string, method: 0 | 8 = 8): Buffer {
  const raw = Buffer.from(content, 'utf8');
  const data = method === 8 ? deflateRawSync(raw) : raw;
  const nameBytes = Buffer.from(name, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = local.length + nameBytes.length + data.length;
  const centralSize = central.length + nameBytes.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, nameBytes, data, central, nameBytes, eocd]);
}

const AGG_CSV = [
  'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker',
  '1,100.5,2,1,1,1000,false',
  '2,100.4,1.5,2,3,1500,true',
].join('\n');

describe('zip reader', () => {
  it('reads deflated and stored entries', () => {
    for (const method of [0, 8] as const) {
      const [entry] = readZipEntries(makeZip('a.csv', 'hello,world\n', method));
      expect(entry.name).toBe('a.csv');
      expect(entry.data.toString()).toBe('hello,world\n');
    }
  });
});

describe('archive layout', () => {
  it('mirrors data.binance.vision paths', () => {
    expect(archivePath({ kind: 'aggTrades', symbol: 'ETHUSDT', period: '2026-09-03' })).toBe(
      'data/futures/um/daily/aggTrades/ETHUSDT/ETHUSDT-aggTrades-2026-09-03.zip',
    );
    expect(
      archiveUrl({ kind: 'klines', symbol: 'ETHUSDT', period: '2026-09-03', interval: '1m' }),
    ).toBe(
      'https://data.binance.vision/data/futures/um/daily/klines/ETHUSDT/1m/ETHUSDT-1m-2026-09-03.zip',
    );
    expect(archivePath({ kind: 'fundingRate', symbol: 'ETHUSDT', period: '2026-09' })).toBe(
      'data/futures/um/monthly/fundingRate/ETHUSDT/ETHUSDT-fundingRate-2026-09.zip',
    );
    expect(() => archivePath({ kind: 'klines', symbol: 'X', period: '2026-01-01' })).toThrow();
  });

  it('supports monthly kline archives', () => {
    expect(
      archivePath({
        kind: 'klines',
        symbol: 'BTCUSDT',
        period: '2020-01',
        interval: '1h',
        cadence: 'monthly',
      }),
    ).toBe('data/futures/um/monthly/klines/BTCUSDT/1h/BTCUSDT-1h-2020-01.zip');
    expect(() =>
      archivePath({ kind: 'aggTrades', symbol: 'X', period: '2020-01', cadence: 'monthly' }),
    ).toThrow();
  });

  it('supports spot kline archives', () => {
    expect(
      archivePath({
        kind: 'klines',
        symbol: 'BTCUSDT',
        period: '2020-01',
        interval: '1h',
        cadence: 'monthly',
        market: 'spot',
      }),
    ).toBe('data/spot/monthly/klines/BTCUSDT/1h/BTCUSDT-1h-2020-01.zip');
    expect(() =>
      archivePath({ kind: 'fundingRate', symbol: 'BTCUSDT', period: '2020-01', market: 'spot' }),
    ).toThrow();
  });

  it('expands date ranges', () => {
    expect(dayRange('2026-08-30', '2026-09-02')).toEqual([
      '2026-08-30',
      '2026-08-31',
      '2026-09-01',
      '2026-09-02',
    ]);
    expect(monthRange('2026-08-30', '2026-10-01')).toEqual(['2026-08', '2026-09', '2026-10']);
  });
});

describe('parsers', () => {
  it('parses aggTrades with aggressor side', () => {
    const trades = parseAggTradesCsv(AGG_CSV);
    expect([...trades.price]).toEqual([100.5, 100.4]);
    expect([...trades.timeMs]).toEqual([1000, 1500]);
    expect([...trades.buyerMaker]).toEqual([0, 1]);
    const roundTrip = decodeAggTrades(encodeAggTrades(trades));
    expect([...roundTrip.price]).toEqual([100.5, 100.4]);
    expect([...roundTrip.quantity]).toEqual([2, 1.5]);
  });

  it('parses klines and funding', () => {
    const klines = parseKlinesCsv(
      'open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore\n' +
        '60000,1,2,0.5,1.5,10,119999,15,7,6,9,0\n',
    );
    expect(klines[0]).toMatchObject({ openTimeMs: 60000, high: 2, takerBuyVolume: 6, trades: 7 });
    const funding = parseFundingRateCsv(
      'calc_time,funding_interval_hours,last_funding_rate\n1788220800005,8,0.00005716\n',
    );
    expect(funding).toEqual([{ timeMs: 1788220800005, rate: 0.00005716 }]);
    expect(parseChecksumFile(`${'a'.repeat(64)}  file.zip\n`)).toBe('a'.repeat(64));
  });
});

describe('downloadArchive', () => {
  const ref = { kind: 'aggTrades', symbol: 'ETHUSDT', period: '2026-09-03' } as const;

  function fakeFetch(files: Record<string, Buffer | string>, calls: string[]): FetchLike {
    return (url: string) => {
      calls.push(url);
      const body = files[url];
      const buffer = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
      return Promise.resolve({
        ok: body !== undefined,
        status: body === undefined ? 404 : 200,
        arrayBuffer: () =>
          Promise.resolve(
            buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length),
          ),
        text: () => Promise.resolve(buffer.toString('utf8')),
      });
    };
  }

  it('verifies the checksum, caches and resumes', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'bp-'));
    const zip = makeZip('ETHUSDT-aggTrades-2026-09-03.csv', AGG_CSV);
    const url = archiveUrl(ref);
    const calls: string[] = [];
    const fetchImpl = fakeFetch(
      { [url]: zip, [`${url}.CHECKSUM`]: `${sha256Hex(zip)}  x.zip` },
      calls,
    );
    const first = await downloadArchive(ref, { cacheDir, fetchImpl });
    expect(first.status).toBe('DOWNLOADED');
    expect(readFileSync(localArchivePath(cacheDir, ref))).toEqual(zip);
    const second = await downloadArchive(ref, { cacheDir, fetchImpl });
    expect(second.status).toBe('CACHED');
    expect(calls).toHaveLength(2);
    const trades = loadAggTradesDay(cacheDir, 'ETHUSDT', '2026-09-03');
    expect(trades?.price.length).toBe(2);
    expect(existsSync(`${localArchivePath(cacheDir, ref)}.agt1`)).toBe(true);
    expect(loadAggTradesDay(cacheDir, 'ETHUSDT', '2026-09-03')?.timeMs[1]).toBe(1500);
  });

  it('rejects a checksum mismatch and remembers 404s', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'bp-'));
    const url = archiveUrl(ref);
    const bad = await downloadArchive(ref, {
      cacheDir,
      fetchImpl: fakeFetch({ [url]: 'zipbytes', [`${url}.CHECKSUM`]: `${'0'.repeat(64)} x` }, []),
    });
    expect(bad.status).toBe('FAILED');
    expect(existsSync(localArchivePath(cacheDir, ref))).toBe(false);
    const calls: string[] = [];
    const missing = await downloadArchive(ref, { cacheDir, fetchImpl: fakeFetch({}, calls) });
    expect(missing.status).toBe('MISSING');
    const again = await downloadArchive(ref, { cacheDir, fetchImpl: fakeFetch({}, calls) });
    expect(again.status).toBe('MISSING');
    expect(calls).toHaveLength(1);
  });
});
