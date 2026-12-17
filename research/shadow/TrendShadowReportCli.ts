/**
 * `npm run ops:shadow:trend-report` — offline evaluation of the trend-ensemble shadow from
 * the state the bot persisted (`<data-dir>/trend-ensemble/`), plus tracking against the
 * frozen research engine re-run on the public data.binance.vision archives.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { loadData } from '../backtest/data';
import { DATA_FROM } from '../backtest/frozenCandidates';
import { downloadMonitorData } from '../monitor/monitorData';
import { TrendPaperStore } from '../../src/strategies/trend-ensemble/application/TrendPaperStore';
import {
  formatTrendShadowReport,
  realizedMetrics,
  selectDays,
  trackingVsResearch,
} from './trendShadowReport';

const HELP = `
Usage: npm run ops:shadow:trend-report -- [options]

Evaluates the trend-ensemble shadow (paper portfolio of the frozen ens-1d-LS) from the
state the bot persisted, offline:
  - realized paper performance: return, Sharpe (month-block bootstrap CI from 60 days),
    max drawdown, turnover, cost share, funding;
  - tracking vs research: the frozen research engine re-run on the same days with the
    public data.binance.vision archives (flat before the paper start, same equity). Any
    divergence means an implementation or data problem.

Options:
  --data-dir <dir>    bot runtime.data_dir (default data); reads <dir>/trend-ensemble/
  --since <YYYY-MM-DD>  first day of the evaluation window (default: paper start)
  --until <YYYY-MM-DD>  last day (default: last processed day)
  --cache-dir <dir>   public data cache (default research/data/cache/binance-public)
  --download          download missing public archives first (data.binance.vision, no keys)
  --no-research       skip the tracking against research
  --out <file.md>     also write the report to a file
  --help              show this help

Never contacts Binance. Without --download it reads the cache only; days not yet in the
public archives are listed as not covered.
`;

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`);
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const dataDir = resolve(optionValue(argv, '--data-dir') ?? 'data');
  const store = new TrendPaperStore(join(dataDir, 'trend-ensemble'));
  const state = store.loadState();
  if (!state) {
    process.stderr.write(`no trend-ensemble state in ${store.dir}\n`);
    return 1;
  }
  const days = selectDays(
    store.loadDays(state),
    optionValue(argv, '--since'),
    optionValue(argv, '--until'),
  );
  const metrics = realizedMetrics(days);

  let tracking;
  let trackingNote: string | undefined;
  if (argv.includes('--no-research')) trackingNote = 'Omitido (--no-research).';
  else if (days.length) {
    const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
    const lastDay = days[days.length - 1].day;
    // One more day: the targets of the last day execute at the next open.
    const toDay = new Date(Date.parse(`${lastDay}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    if (argv.includes('--download')) {
      log(`downloading missing public archives up to ${toDay.slice(0, 7)} into ${cacheDir}`);
      await downloadMonitorData({
        cacheDir,
        symbols: state.symbols,
        fromMonth: DATA_FROM.slice(0, 7),
        asOf: toDay.slice(0, 7),
        log,
      });
    }
    if (!existsSync(cacheDir)) {
      trackingNote = `Sin caché pública en ${cacheDir}: ejecuta con --download o npm run research:monitor:candidates.`;
    } else {
      log(`loading public data ${DATA_FROM} → ${toDay}`);
      const data = loadData(cacheDir, state.symbols, DATA_FROM, toDay, {
        dailyKlinesFallback: true,
      });
      tracking = trackingVsResearch(days, state, data);
    }
  }
  const text = formatTrendShadowReport({
    state,
    metrics,
    tracking,
    trackingNote,
    generatedAt: new Date().toISOString(),
  });
  process.stdout.write(text);
  const out = optionValue(argv, '--out');
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, text);
  }
  return tracking && tracking.divergentDays.length ? 2 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`);
    process.exitCode = 1;
  },
);
