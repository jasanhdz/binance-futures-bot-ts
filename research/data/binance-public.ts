/**
 * Public Binance USD-M futures market data from https://data.binance.vision (no keys).
 *
 * - URL layout, download with SHA-256 checksum verification and a resumable local cache
 *   (a verified archive is never downloaded again; a 404 is remembered as missing).
 * - Parsers for aggTrades, klines, funding-rate and daily `metrics` (5-minute open interest,
 *   long/short ratios, taker volume ratio) CSVs, plus a compact binary cache of
 *   parsed aggTrades so repeated analyses do not re-parse ~100 MB CSVs.
 *
 * Library only; the CLI is `binance-public-cli.ts` (`npm run research:data:download`).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readZipEntries } from './zip';

export const BINANCE_PUBLIC_BASE_URL = 'https://data.binance.vision';
export const DEFAULT_CACHE_DIR = join(__dirname, 'cache', 'binance-public');

/**
 * Daily kinds. `metrics` = 5-minute open interest, top-trader and global long/short ratios
 * and taker buy/sell volume ratio (published from 2020-09 for BTCUSDT and from 2021-12 for
 * most other perpetuals). Binance does not publish `liquidationSnapshot` for USD-M (only
 * COIN-M, from 2023-06), so it is not offered here.
 */
export type DailyKind = 'aggTrades' | 'klines' | 'bookTicker' | 'premiumIndexKlines' | 'metrics';
export type MonthlyKind = 'fundingRate';
export type DataKind = DailyKind | MonthlyKind;

export interface ArchiveRef {
  readonly kind: DataKind;
  readonly symbol: string;
  /** `YYYY-MM-DD` for daily kinds, `YYYY-MM` for monthly kinds. */
  readonly period: string;
  /** Kline interval (klines / premiumIndexKlines only). */
  readonly interval?: string;
  /**
   * Archive cadence. `fundingRate` is always monthly; klines default to daily and may be
   * `monthly` (one file per month, `period` = `YYYY-MM`), which is far fewer files for
   * long histories.
   */
  readonly cadence?: 'daily' | 'monthly';
  /**
   * Market of the archive: USD-M futures (default) or spot. Spot only offers klines here
   * (used for the spot leg of cash-and-carry research).
   */
  readonly market?: Market;
}

export type Market = 'futures-um' | 'spot';

export function isMonthlyKind(kind: DataKind): kind is MonthlyKind {
  return kind === 'fundingRate';
}

/** Path relative to the base URL and to the cache dir (mirrors the public layout). */
export function archiveCadence(ref: ArchiveRef): 'daily' | 'monthly' {
  if (isMonthlyKind(ref.kind)) return 'monthly';
  return ref.cadence ?? 'daily';
}

export function archivePath(ref: ArchiveRef): string {
  const cadence = archiveCadence(ref);
  if (
    cadence === 'monthly' &&
    ref.kind !== 'fundingRate' &&
    ref.kind !== 'klines' &&
    ref.kind !== 'premiumIndexKlines'
  ) {
    throw new Error(`${ref.kind} has no monthly archives in this tool`);
  }
  const needsInterval = ref.kind === 'klines' || ref.kind === 'premiumIndexKlines';
  if (needsInterval && !ref.interval) throw new Error(`${ref.kind} requires an interval`);
  const spot = ref.market === 'spot';
  if (spot && ref.kind !== 'klines') throw new Error(`spot archives: only klines are supported`);
  const root = spot ? 'data/spot' : 'data/futures/um';
  const folder = needsInterval
    ? `${root}/${cadence}/${ref.kind}/${ref.symbol}/${ref.interval}`
    : `${root}/${cadence}/${ref.kind}/${ref.symbol}`;
  const stem = needsInterval
    ? `${ref.symbol}-${ref.interval}-${ref.period}`
    : `${ref.symbol}-${ref.kind}-${ref.period}`;
  return `${folder}/${stem}.zip`;
}

export function archiveUrl(ref: ArchiveRef, baseUrl = BINANCE_PUBLIC_BASE_URL): string {
  return `${baseUrl}/${archivePath(ref)}`;
}

export function localArchivePath(cacheDir: string, ref: ArchiveRef): string {
  return join(cacheDir, archivePath(ref));
}

/** Inclusive list of `YYYY-MM-DD` days. */
export function dayRange(from: string, to: string): string[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error('invalid date range');
  const days: string[] = [];
  for (let t = start; t <= end; t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}

/** Inclusive list of `YYYY-MM` months touched by a day range. */
export function monthRange(from: string, to: string): string[] {
  return [...new Set(dayRange(from, to).map((day) => day.slice(0, 7)))];
}

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Parses a `.CHECKSUM` file (`<sha256>  <filename>`). */
export function parseChecksumFile(text: string): string {
  const match = /^([0-9a-f]{64})\b/i.exec(text.trim());
  if (!match) throw new Error('unrecognized checksum file');
  return match[1].toLowerCase();
}

export type FetchLike = (url: string) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}>;

export type DownloadStatus = 'CACHED' | 'DOWNLOADED' | 'MISSING' | 'FAILED';

export interface DownloadResult {
  readonly ref: ArchiveRef;
  readonly status: DownloadStatus;
  readonly bytes: number;
  readonly detail?: string;
}

/**
 * Downloads one archive into the cache if not already verified. The zip is written to a
 * temporary name and renamed only after its SHA-256 matches the published checksum, so
 * an interrupted run leaves nothing that looks valid (resumable by re-running).
 */
export async function downloadArchive(
  ref: ArchiveRef,
  options: { cacheDir: string; fetchImpl?: FetchLike; baseUrl?: string },
): Promise<DownloadResult> {
  const target = localArchivePath(options.cacheDir, ref);
  const verifiedMarker = `${target}.verified`;
  const missingMarker = `${target}.missing`;
  if (existsSync(target) && existsSync(verifiedMarker)) {
    return { ref, status: 'CACHED', bytes: readFileSync(target).length };
  }
  if (existsSync(missingMarker)) return { ref, status: 'MISSING', bytes: 0 };
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
  const url = archiveUrl(ref, options.baseUrl);
  mkdirSync(dirname(target), { recursive: true });
  try {
    const response = await fetchImpl(url);
    if (response.status === 404) {
      writeFileSync(missingMarker, `${new Date().toISOString()} 404 ${url}\n`);
      return { ref, status: 'MISSING', bytes: 0 };
    }
    if (!response.ok) return { ref, status: 'FAILED', bytes: 0, detail: `HTTP ${response.status}` };
    const data = Buffer.from(await response.arrayBuffer());
    const checksumResponse = await fetchImpl(`${url}.CHECKSUM`);
    if (!checksumResponse.ok) {
      return {
        ref,
        status: 'FAILED',
        bytes: 0,
        detail: `checksum HTTP ${checksumResponse.status}`,
      };
    }
    const expected = parseChecksumFile(await checksumResponse.text());
    const actual = sha256Hex(data);
    if (expected !== actual) {
      return { ref, status: 'FAILED', bytes: 0, detail: `checksum mismatch ${actual}` };
    }
    const temporary = `${target}.partial`;
    writeFileSync(temporary, data);
    renameSync(temporary, target);
    writeFileSync(verifiedMarker, `${actual}\n`);
    return { ref, status: 'DOWNLOADED', bytes: data.length };
  } catch (error) {
    return { ref, status: 'FAILED', bytes: 0, detail: (error as Error).message };
  }
}

/** Runs downloads with bounded concurrency, reporting each result. */
export async function downloadAll(
  refs: readonly ArchiveRef[],
  options: {
    cacheDir: string;
    concurrency?: number;
    fetchImpl?: FetchLike;
    onResult?: (result: DownloadResult) => void;
  },
): Promise<DownloadResult[]> {
  const results: DownloadResult[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < refs.length) {
      const ref = refs[next];
      next += 1;
      const result = await downloadArchive(ref, options);
      results.push(result);
      options.onResult?.(result);
    }
  };
  const workers = Array.from({ length: Math.max(1, options.concurrency ?? 4) }, () => worker());
  await Promise.all(workers);
  return results;
}

/** Text of the single CSV inside a cached archive, or undefined when not cached. */
export function readArchiveCsv(cacheDir: string, ref: ArchiveRef): string | undefined {
  const path = localArchivePath(cacheDir, ref);
  if (!existsSync(path)) return undefined;
  const entries = readZipEntries(readFileSync(path));
  if (entries.length === 0) return undefined;
  return entries[0].data.toString('utf8');
}

// ---------------------------------------------------------------------------
// Parsers

/** Columnar aggTrades (one UTC day or a concatenation, sorted by time). */
export interface AggTrades {
  readonly timeMs: Float64Array;
  readonly price: Float64Array;
  readonly quantity: Float32Array;
  /** 1 when the buyer was the maker, i.e. the aggressor SOLD (trade at the bid). */
  readonly buyerMaker: Uint8Array;
}

function* csvRows(text: string): Generator<string[]> {
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end).trim();
    start = end + 1;
    if (line.length === 0) continue;
    const first = line.charCodeAt(0);
    if (first < 48 || first > 57) continue; // header row
    yield line.split(',');
  }
}

/** Parses `agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker`. */
export function parseAggTradesCsv(text: string): AggTrades {
  const time: number[] = [];
  const price: number[] = [];
  const quantity: number[] = [];
  const buyerMaker: number[] = [];
  for (const row of csvRows(text)) {
    price.push(Number(row[1]));
    quantity.push(Number(row[2]));
    time.push(Number(row[5]));
    buyerMaker.push(row[6] === 'true' || row[6] === 'True' ? 1 : 0);
  }
  return {
    timeMs: Float64Array.from(time),
    price: Float64Array.from(price),
    quantity: Float32Array.from(quantity),
    buyerMaker: Uint8Array.from(buyerMaker),
  };
}

export interface Kline {
  readonly openTimeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly takerBuyVolume: number;
  readonly trades: number;
}

export function parseKlinesCsv(text: string): Kline[] {
  const klines: Kline[] = [];
  for (const row of csvRows(text)) {
    klines.push({
      openTimeMs: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      trades: Number(row[8]),
      takerBuyVolume: Number(row[9]),
    });
  }
  return klines;
}

export interface FundingRateRow {
  readonly timeMs: number;
  readonly rate: number;
}

/** Parses `calc_time,funding_interval_hours,last_funding_rate`. */
export function parseFundingRateCsv(text: string): FundingRateRow[] {
  const rows: FundingRateRow[] = [];
  for (const row of csvRows(text)) rows.push({ timeMs: Number(row[0]), rate: Number(row[2]) });
  return rows;
}

/** One 5-minute snapshot of the daily `metrics` archive. */
export interface MetricsRow {
  /** Snapshot time (`create_time`, UTC) in ms. */
  readonly timeMs: number;
  /** Open interest in contracts (base asset). */
  readonly openInterest: number;
  /** Open interest in USDT. */
  readonly openInterestValue: number;
  /** Top traders' long/short ratio by accounts. */
  readonly topTraderAccountRatio: number;
  /** Top traders' long/short ratio by positions. */
  readonly topTraderPositionRatio: number;
  /** Global long/short account ratio. */
  readonly longShortAccountRatio: number;
  /** Taker buy/sell volume ratio. */
  readonly takerBuySellRatio: number;
}

function parseUtcTimestamp(value: string): number {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return Date.parse(`${trimmed.replace(' ', 'T')}Z`);
}

const optionalNumber = (value: string | undefined): number =>
  value === undefined || value.trim() === '' ? Number.NaN : Number(value);

/**
 * Parses `create_time,symbol,sum_open_interest,sum_open_interest_value,
 * count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,count_long_short_ratio,
 * sum_taker_long_short_vol_ratio`. Rows come unordered and sometimes duplicated: the
 * result is sorted by time with duplicates (same timestamp) dropped.
 */
export function parseMetricsCsv(text: string): MetricsRow[] {
  const rows: MetricsRow[] = [];
  for (const row of csvRows(text)) {
    const timeMs = parseUtcTimestamp(row[0]);
    if (!Number.isFinite(timeMs)) continue;
    rows.push({
      timeMs,
      openInterest: optionalNumber(row[2]),
      openInterestValue: optionalNumber(row[3]),
      topTraderAccountRatio: optionalNumber(row[4]),
      topTraderPositionRatio: optionalNumber(row[5]),
      longShortAccountRatio: optionalNumber(row[6]),
      takerBuySellRatio: optionalNumber(row[7]),
    });
  }
  rows.sort((a, b) => a.timeMs - b.timeMs);
  return rows.filter((row, index) => index === 0 || rows[index - 1].timeMs !== row.timeMs);
}

/** Metrics snapshots of the given days from cached daily archives (sorted, deduplicated). */
export function loadMetricsDays(
  cacheDir: string,
  symbol: string,
  days: readonly string[],
): MetricsRow[] {
  const rows: MetricsRow[] = [];
  for (const day of days) {
    const csv = readArchiveCsv(cacheDir, { kind: 'metrics', symbol, period: day });
    if (csv !== undefined) rows.push(...parseMetricsCsv(csv));
  }
  rows.sort((a, b) => a.timeMs - b.timeMs);
  return rows.filter((row, index) => index === 0 || rows[index - 1].timeMs !== row.timeMs);
}

// ---------------------------------------------------------------------------
// Binary cache of parsed aggTrades

const AGG_MAGIC = 0x31544741; // "AGT1"

export function encodeAggTrades(trades: AggTrades): Buffer {
  const n = trades.timeMs.length;
  const buffer = Buffer.alloc(8 + n * (8 + 8 + 4 + 1));
  buffer.writeUInt32LE(AGG_MAGIC, 0);
  buffer.writeUInt32LE(n, 4);
  let offset = 8;
  Buffer.from(trades.timeMs.buffer, trades.timeMs.byteOffset, n * 8).copy(buffer, offset);
  offset += n * 8;
  Buffer.from(trades.price.buffer, trades.price.byteOffset, n * 8).copy(buffer, offset);
  offset += n * 8;
  Buffer.from(trades.quantity.buffer, trades.quantity.byteOffset, n * 4).copy(buffer, offset);
  offset += n * 4;
  Buffer.from(trades.buyerMaker.buffer, trades.buyerMaker.byteOffset, n).copy(buffer, offset);
  return buffer;
}

export function decodeAggTrades(buffer: Buffer): AggTrades {
  if (buffer.readUInt32LE(0) !== AGG_MAGIC) throw new Error('not an AGT1 file');
  const n = buffer.readUInt32LE(4);
  // Copy into fresh aligned buffers (Float64Array requires 8-byte alignment).
  const copy = (start: number, bytes: number): ArrayBuffer => {
    const out = new ArrayBuffer(bytes);
    buffer.copy(Buffer.from(out), 0, start, start + bytes);
    return out;
  };
  let offset = 8;
  const timeMs = new Float64Array(copy(offset, n * 8));
  offset += n * 8;
  const price = new Float64Array(copy(offset, n * 8));
  offset += n * 8;
  const quantity = new Float32Array(copy(offset, n * 4));
  offset += n * 4;
  const buyerMaker = new Uint8Array(copy(offset, n));
  return { timeMs, price, quantity, buyerMaker };
}

/**
 * Loads one symbol-day of aggTrades from the cache: the parsed binary if present,
 * otherwise parses the verified zip and writes the binary next to it.
 */
export function loadAggTradesDay(
  cacheDir: string,
  symbol: string,
  day: string,
): AggTrades | undefined {
  const ref: ArchiveRef = { kind: 'aggTrades', symbol, period: day };
  const binary = `${localArchivePath(cacheDir, ref)}.agt1`;
  if (existsSync(binary)) return decodeAggTrades(readFileSync(binary));
  const csv = readArchiveCsv(cacheDir, ref);
  if (csv === undefined) return undefined;
  const trades = parseAggTradesCsv(csv);
  writeFileSync(binary, encodeAggTrades(trades));
  return trades;
}

export function loadKlinesDay(
  cacheDir: string,
  symbol: string,
  day: string,
  interval = '1m',
): Kline[] | undefined {
  const csv = readArchiveCsv(cacheDir, { kind: 'klines', symbol, period: day, interval });
  return csv === undefined ? undefined : parseKlinesCsv(csv);
}

/** Klines of one month from a cached monthly archive (`period` = `YYYY-MM`). */
export function loadKlinesMonth(
  cacheDir: string,
  symbol: string,
  month: string,
  interval = '1h',
  market: Market = 'futures-um',
): Kline[] | undefined {
  const csv = readArchiveCsv(cacheDir, {
    kind: 'klines',
    symbol,
    period: month,
    interval,
    cadence: 'monthly',
    ...(market === 'spot' ? { market } : {}),
  });
  return csv === undefined ? undefined : parseKlinesCsv(csv);
}

/** Premium index klines of one month from a cached monthly archive (`period` = `YYYY-MM`). */
export function loadPremiumIndexMonth(
  cacheDir: string,
  symbol: string,
  month: string,
  interval = '1h',
): Kline[] | undefined {
  const csv = readArchiveCsv(cacheDir, {
    kind: 'premiumIndexKlines',
    symbol,
    period: month,
    interval,
    cadence: 'monthly',
  });
  return csv === undefined ? undefined : parseKlinesCsv(csv);
}

export function loadFundingRates(
  cacheDir: string,
  symbol: string,
  months: readonly string[],
): FundingRateRow[] {
  const rows: FundingRateRow[] = [];
  for (const month of months) {
    const csv = readArchiveCsv(cacheDir, { kind: 'fundingRate', symbol, period: month });
    if (csv !== undefined) rows.push(...parseFundingRateCsv(csv));
  }
  return rows.sort((a, b) => a.timeMs - b.timeMs);
}
