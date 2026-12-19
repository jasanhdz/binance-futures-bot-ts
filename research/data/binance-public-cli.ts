/**
 * research:data:download — fetch public USD-M futures archives from data.binance.vision
 * into a local, gitignored, resumable cache with SHA-256 verification. No API keys.
 */
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import {
  type ArchiveRef,
  type DataKind,
  DEFAULT_CACHE_DIR,
  dayRange,
  downloadAll,
  isMonthlyKind,
  type Market,
  monthRange,
} from './binance-public';

const HELP = `
Usage: npm run research:data:download -- --kind <kind> --symbols <A,B> (--from <day> --to <day> | --dates <d1,d2>) [options]

Downloads public Binance USD-M futures archives (https://data.binance.vision, no keys)
into a local cache, verifying each zip against its published .CHECKSUM. Re-running skips
verified files and remembered 404s, so interrupted downloads resume.

Kinds:
  aggTrades            daily aggregated trades (price, qty, time, aggressor side)
  klines               klines; needs --interval (default 1m); daily files, or one file per
                       month with --monthly (period = months touched by the range)
  premiumIndexKlines   premium index klines; needs --interval; daily files, or monthly with --monthly
  bookTicker           daily best bid/ask (Binance stopped publishing it for USD-M; mostly 404)
  fundingRate          monthly funding rates (months touched by the date range)
  metrics              daily 5-minute open interest, long/short ratios and taker volume ratio
                       (from 2020-09 for BTCUSDT, 2021-12 for most perpetuals). Note: USD-M
                       liquidationSnapshot archives are not published by Binance.

Options:
  --kind <kind>          one of the kinds above (required)
  --symbols <list>       comma-separated symbols, e.g. BTCUSDT,ETHUSDT (required)
  --from <YYYY-MM-DD>    first day (inclusive)
  --to <YYYY-MM-DD>      last day (inclusive)
  --dates <list>         explicit comma-separated days instead of --from/--to
  --interval <i>         kline interval (default 1m)
  --monthly              klines / premiumIndexKlines: fetch monthly archives instead of daily ones
  --market <m>           futures-um (default) or spot (klines only; data/spot/... archives)
  --cache-dir <dir>      cache root (default research/data/cache/binance-public, gitignored)
  --concurrency <n>      parallel downloads (default 4)
  --dry-run              print the URLs that would be fetched and exit
  --help                 show this help

Examples:
  npm run research:data:download -- --kind aggTrades --symbols ETHUSDT,SOLUSDT --from 2026-08-15 --to 2026-10-13
  npm run research:data:download -- --kind klines --interval 1h --monthly --symbols BTCUSDT --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind metrics --symbols BTCUSDT,ETHUSDT --from 2021-12-01 --to 2026-11-30 --concurrency 8
  npm run research:data:download -- --kind klines --market spot --interval 1h --monthly --symbols BTCUSDT --from 2020-01-01 --to 2026-11-30
`;

function buildRefs(argv: readonly string[]): ArchiveRef[] {
  const kind = optionValue(argv, '--kind') as DataKind | undefined;
  const symbols = (optionValue(argv, '--symbols') ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (!kind || symbols.length === 0) throw new Error('--kind and --symbols are required');
  const interval = optionValue(argv, '--interval') ?? '1m';
  const monthlyKlines = argv.includes('--monthly');
  if (monthlyKlines && kind !== 'klines' && kind !== 'premiumIndexKlines')
    throw new Error('--monthly is only supported for klines and premiumIndexKlines');
  const market = (optionValue(argv, '--market') ?? 'futures-um') as Market;
  if (market !== 'futures-um' && market !== 'spot') throw new Error(`unknown --market ${market}`);
  if (market === 'spot' && kind !== 'klines') throw new Error('--market spot supports klines only');
  const monthly = isMonthlyKind(kind) || monthlyKlines;
  const explicit = optionValue(argv, '--dates');
  const from = optionValue(argv, '--from');
  const to = optionValue(argv, '--to');
  let days: string[];
  if (explicit)
    days = explicit
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean);
  else if (from && to) days = dayRange(from, to);
  else throw new Error('give --from and --to, or --dates');
  const periods = monthly ? [...new Set(days.map((d) => d.slice(0, 7)))] : [...new Set(days)];
  if (monthly && from && to) periods.splice(0, periods.length, ...monthRange(from, to));
  const refs: ArchiveRef[] = [];
  for (const symbol of symbols) {
    for (const period of periods) {
      refs.push(
        kind === 'klines' || kind === 'premiumIndexKlines'
          ? {
              kind,
              symbol,
              period,
              interval,
              ...(monthlyKlines ? { cadence: 'monthly' } : {}),
              ...(market === 'spot' ? { market } : {}),
            }
          : { kind, symbol, period },
      );
    }
  }
  return refs;
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const refs = buildRefs(argv);
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  if (argv.includes('--dry-run')) {
    const { archiveUrl } = await import('./binance-public');
    for (const ref of refs) process.stdout.write(`${archiveUrl(ref)}\n`);
    return 0;
  }
  const concurrency = Number(optionValue(argv, '--concurrency') ?? '4');
  const counts: Record<string, number> = { CACHED: 0, DOWNLOADED: 0, MISSING: 0, FAILED: 0 };
  let bytes = 0;
  const results = await downloadAll(refs, {
    cacheDir,
    concurrency,
    onResult: (result) => {
      counts[result.status] += 1;
      bytes += result.bytes;
      const label = `${result.ref.symbol} ${result.ref.kind} ${result.ref.period}`;
      process.stdout.write(
        `${result.status.padEnd(10)} ${label}${result.detail ? ` (${result.detail})` : ''}\n`,
      );
    },
  });
  process.stdout.write(
    `\n${results.length} archives: ${JSON.stringify(counts)}; ${(bytes / 1e6).toFixed(1)} MB in cache for these refs (${cacheDir})\n`,
  );
  return counts.FAILED > 0 ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 2;
  },
);
