/**
 * Public-data plumbing for the candidate monitor: which month to evaluate, which archives
 * to download from data.binance.vision (1h klines + fundingRate, checksum-verified and
 * resumable via `downloadAll`), and whether the months after the studies are complete.
 *
 * data.binance.vision publishes monthly archives a few days after month end. For the
 * months after the studies, a month whose monthly klines are not out yet is completed
 * with its daily 1h archives. Funding only exists as monthly archives: a month without
 * them is incomplete, and the default as-of then steps back to the previous month.
 */
import { existsSync, unlinkSync } from 'node:fs';
import {
  type ArchiveRef,
  type DownloadResult,
  type FetchLike,
  dayRange,
  downloadAll,
  localArchivePath,
  monthRange,
} from '../data/binance-public';
import { lastDayOfMonth } from '../backtest/bars';

/** Last month whose data was part of the studies (frozen period 2020-01 → 2026-11). */
export const STUDY_LAST_MONTH = '2026-11';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isMonth(value: string): boolean {
  return MONTH_RE.test(value);
}

export function addMonths(month: string, delta: number): string {
  const [year, m] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, m - 1 + delta, 1));
  return date.toISOString().slice(0, 7);
}

/** The last complete calendar month (UTC) at `now`. */
export function lastCompleteMonth(now: Date): string {
  return addMonths(now.toISOString().slice(0, 7), -1);
}

/** Months after the studies up to `asOf` (empty when `asOf` ≤ the study's last month). */
export function postStudyMonths(asOf: string): string[] {
  const out: string[] = [];
  for (let month = addMonths(STUDY_LAST_MONTH, 1); month <= asOf; month = addMonths(month, 1)) {
    out.push(month);
  }
  return out;
}

const monthlyKlines = (symbol: string, period: string): ArchiveRef => ({
  kind: 'klines',
  symbol,
  period,
  interval: '1h',
  cadence: 'monthly',
});
const dailyKlines = (symbol: string, period: string): ArchiveRef => ({
  kind: 'klines',
  symbol,
  period,
  interval: '1h',
});
const monthlyFunding = (symbol: string, period: string): ArchiveRef => ({
  kind: 'fundingRate',
  symbol,
  period,
});

/** Monthly 1h klines + fundingRate refs of `symbols` for every month in [fromMonth, toMonth]. */
export function monthlyRefs(
  symbols: readonly string[],
  fromMonth: string,
  toMonth: string,
): ArchiveRef[] {
  const months = monthRange(`${fromMonth}-01`, lastDayOfMonth(toMonth));
  return symbols.flatMap((symbol) =>
    months.flatMap((month) => [monthlyKlines(symbol, month), monthlyFunding(symbol, month)]),
  );
}

/** Daily 1h kline refs for every day of `month`. */
export function dailyRefs(symbol: string, month: string): ArchiveRef[] {
  return dayRange(`${month}-01`, lastDayOfMonth(month)).map((day) => dailyKlines(symbol, day));
}

const cached = (cacheDir: string, ref: ArchiveRef) => {
  const path = localArchivePath(cacheDir, ref);
  return existsSync(path) && existsSync(`${path}.verified`);
};

/**
 * Forgets remembered 404s (`.missing` markers) of post-study months: a 404 there usually
 * means "not published yet", not "never exists", so it must be retried on the next run.
 */
export function clearRecentMissingMarkers(
  cacheDir: string,
  symbols: readonly string[],
  asOf: string,
): number {
  let removed = 0;
  for (const month of postStudyMonths(asOf)) {
    for (const symbol of symbols) {
      for (const ref of [
        monthlyKlines(symbol, month),
        monthlyFunding(symbol, month),
        ...dailyRefs(symbol, month),
      ]) {
        const marker = `${localArchivePath(cacheDir, ref)}.missing`;
        if (existsSync(marker)) {
          unlinkSync(marker);
          removed += 1;
        }
      }
    }
  }
  return removed;
}

/** What is missing for a post-study month to be usable (empty = complete). */
export function missingForMonth(
  cacheDir: string,
  symbols: readonly string[],
  month: string,
): string[] {
  const missing: string[] = [];
  for (const symbol of symbols) {
    const klinesOk =
      cached(cacheDir, monthlyKlines(symbol, month)) ||
      dailyRefs(symbol, month).every((ref) => cached(cacheDir, ref));
    if (!klinesOk) missing.push(`${symbol} klines ${month}`);
    if (!cached(cacheDir, monthlyFunding(symbol, month))) {
      missing.push(`${symbol} fundingRate ${month}`);
    }
  }
  return missing;
}

/** Missing items of every post-study month up to `asOf` (studied months are assumed cached). */
export function missingUpTo(cacheDir: string, symbols: readonly string[], asOf: string): string[] {
  return postStudyMonths(asOf).flatMap((month) => missingForMonth(cacheDir, symbols, month));
}

export interface DownloadSummary {
  readonly downloaded: number;
  readonly cached: number;
  readonly missing: number;
  readonly failed: readonly DownloadResult[];
  readonly dailyFallbackMonths: readonly string[];
}

/**
 * Downloads what is missing for `symbols` from `fromMonth` to `asOf`: monthly klines and
 * funding for every month, then, for post-study months whose monthly klines are not
 * published yet, the daily 1h klines of that month.
 */
export async function downloadMonitorData(options: {
  cacheDir: string;
  symbols: readonly string[];
  fromMonth: string;
  asOf: string;
  fetchImpl?: FetchLike;
  concurrency?: number;
  log?: (message: string) => void;
}): Promise<DownloadSummary> {
  const { cacheDir, symbols, asOf } = options;
  const log = options.log ?? (() => undefined);
  const cleared = clearRecentMissingMarkers(cacheDir, symbols, asOf);
  if (cleared > 0) log(`retrying ${cleared} recent archive(s) previously reported missing`);
  const common = {
    cacheDir,
    concurrency: options.concurrency ?? 8,
    fetchImpl: options.fetchImpl,
  };
  const results = await downloadAll(monthlyRefs(symbols, options.fromMonth, asOf), common);
  const recent = new Set(postStudyMonths(asOf));
  const dailyFallback = new Set<string>();
  const dailyTargets: ArchiveRef[] = [];
  for (const result of results) {
    const { ref } = result;
    if (ref.kind !== 'klines' || result.status !== 'MISSING' || !recent.has(ref.period)) continue;
    dailyFallback.add(ref.period);
    dailyTargets.push(...dailyRefs(ref.symbol, ref.period));
  }
  if (dailyTargets.length > 0) {
    log(`monthly klines not published yet for ${[...dailyFallback].join(', ')}: using daily files`);
    results.push(...(await downloadAll(dailyTargets, common)));
  }
  const count = (status: DownloadResult['status']) =>
    results.filter((r) => r.status === status).length;
  return {
    downloaded: count('DOWNLOADED'),
    cached: count('CACHED'),
    missing: count('MISSING'),
    failed: results.filter((r) => r.status === 'FAILED'),
    dailyFallbackMonths: [...dailyFallback].sort(),
  };
}

/**
 * Month to evaluate. An explicit `--as-of` must be complete (error otherwise); the default
 * (last complete month) steps back up to `maxStepsBack` months while data is not out yet.
 */
export function resolveAsOf(options: {
  requested: string | undefined;
  now: Date;
  isComplete: (month: string) => boolean;
  maxStepsBack?: number;
}): { asOf: string; steppedBackFrom?: string } {
  if (options.requested !== undefined) {
    if (!isMonth(options.requested)) throw new Error(`--as-of must be YYYY-MM`);
    if (options.requested < STUDY_LAST_MONTH) {
      throw new Error(`--as-of must be ${STUDY_LAST_MONTH} or later (end of the studies)`);
    }
    const lastComplete = lastCompleteMonth(options.now);
    if (options.requested > lastComplete) {
      throw new Error(`--as-of ${options.requested} is not a complete month yet`);
    }
    if (options.requested > STUDY_LAST_MONTH && !options.isComplete(options.requested)) {
      throw new Error(`data for ${options.requested} is incomplete in the cache`);
    }
    return { asOf: options.requested };
  }
  const target = lastCompleteMonth(options.now);
  let month = target;
  for (let step = 0; step <= (options.maxStepsBack ?? 2); step += 1) {
    if (month <= STUDY_LAST_MONTH || options.isComplete(month)) {
      return month === target ? { asOf: month } : { asOf: month, steppedBackFrom: target };
    }
    month = addMonths(month, -1);
  }
  throw new Error(`no complete month found between ${month} and ${target}`);
}
