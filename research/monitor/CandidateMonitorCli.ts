/**
 * research:monitor:candidates — monthly, no-retuning monitor of the two frozen candidates
 * (`ens-1d-LS`, trend v1; `xs-7d-r1d`, funding carry v1). See docs/research/MONITORING.md.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { lastDayOfMonth } from '../backtest/bars';
import { loadData } from '../backtest/data';
import { DATA_FROM, U12 } from '../backtest/frozenCandidates';
import { writeOutput } from '../backtest/report';
import {
  combineRiskBalanced,
  runTrendCandidate,
  runXsCandidate,
  seriesWindowSummary,
} from './candidates';
import { monitorWindows } from './criteria';
import {
  downloadMonitorData,
  lastCompleteMonth,
  missingForMonth,
  missingUpTo,
  resolveAsOf,
} from './monitorData';
import {
  type MonitorReport,
  historyRows,
  parseHistory,
  renderMarkdown,
  summaryLines,
  upsertHistory,
  withDirection,
} from './monitorReport';
import { sendSummaryToTelegram } from './telegram';

const HELP = `
Usage: npm run research:monitor:candidates -- [options]

Monthly monitor of the two frozen candidates, re-run EXACTLY as frozen (no retuning):
  ens-1d-LS  (docs/research/reports/2026-12-trend-following-v1.md, criteria C1–C6)
  xs-7d-r1d  (docs/research/reports/2026-12-funding-carry-v1.md,  criteria C1–C5)
plus their 50/50 risk-balanced combination (informational). Windows: live OOS
(2024-01 → as-of) and post-study (2026-12 → as-of). Downloads missing public data from
data.binance.vision (1h klines + fundingRate, checksums, resumable; daily klines for a
month whose monthly archive is not published yet). No keys, no signed requests.

Options:
  --cache-dir <dir>   public data cache (default research/data/cache/binance-public)
  --out-dir <dir>     reports (default <cache-dir>/../reports/monitor)
  --as-of <YYYY-MM>   last month to include (default: last complete month; steps back
                      up to 2 months while data.binance.vision has not published it)
  --no-download       use the cache only
  --seeds <n>         random-control seeds per candidate (default 100, seeds 1..n)
  --telegram          send the 5-line summary to the reports channel
                      (TELEGRAM_REPORTS_BOT_TOKEN/TELEGRAM_REPORTS_CHAT_ID, else the alerts
                      bot TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID; skipped with a log line if none)
  --env-file <path>   secrets file for --telegram (default .env at the repo root)
  --help              show this help

Outputs in --out-dir: <as-of>.md, <as-of>.json, history.csv (one row per month and
candidate; re-running a month replaces its rows). Exit code 0 even when criteria fail;
non-zero only on errors.
`;

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`);
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir = optionValue(argv, '--out-dir') ?? join(dirname(cacheDir), 'reports', 'monitor');
  const requested = optionValue(argv, '--as-of');
  const seeds = Number(optionValue(argv, '--seeds') ?? '100');
  if (!Number.isInteger(seeds) || seeds < 1) throw new Error('--seeds must be a positive integer');
  const now = new Date();

  let dailyFallbackMonths: readonly string[] = [];
  if (!argv.includes('--no-download')) {
    const target = requested ?? lastCompleteMonth(now);
    log(`downloading missing public data up to ${target} into ${cacheDir}`);
    const summary = await downloadMonitorData({
      cacheDir,
      symbols: U12,
      fromMonth: DATA_FROM.slice(0, 7),
      asOf: target,
      log,
    });
    log(
      `download: ${summary.downloaded} new, ${summary.cached} cached, ${summary.missing} missing, ${summary.failed.length} failed`,
    );
    for (const failure of summary.failed.slice(0, 10)) {
      log(
        `failed: ${failure.ref.symbol} ${failure.ref.kind} ${failure.ref.period} ${failure.detail ?? ''}`,
      );
    }
    dailyFallbackMonths = summary.dailyFallbackMonths;
  }

  const resolved = resolveAsOf({
    requested,
    now,
    isComplete: (month) => missingUpTo(cacheDir, U12, month).length === 0,
  });
  const { asOf } = resolved;
  if (resolved.steppedBackFrom) {
    const missing = missingForMonth(cacheDir, U12, resolved.steppedBackFrom);
    log(
      `data for ${resolved.steppedBackFrom} incomplete (${missing.slice(0, 3).join('; ')}${missing.length > 3 ? '; …' : ''}); using ${asOf}`,
    );
  }
  dailyFallbackMonths = dailyFallbackMonths.filter((month) => month <= asOf);
  const windows = monitorWindows(asOf);

  log(`loading data ${DATA_FROM} → ${lastDayOfMonth(asOf)}`);
  const data = loadData(cacheDir, U12, DATA_FROM, lastDayOfMonth(asOf), {
    dailyKlinesFallback: true,
  });
  for (const c of data.coverage) {
    if (c.lastDay === undefined || c.lastDay < lastDayOfMonth(asOf)) {
      throw new Error(`${c.symbol}: klines end at ${c.lastDay ?? 'n/a'}, expected ${asOf}`);
    }
  }

  log(`running ens-1d-LS (${seeds} random controls)`);
  const trend = runTrendCandidate(data, windows, seeds, log);
  log(`running xs-7d-r1d (${seeds} random controls)`);
  const carry = runXsCandidate(data, windows, seeds, log);
  const combined = combineRiskBalanced(trend.daily, carry.daily);

  const historyPath = join(outDir, 'history.csv');
  const historyText = existsSync(historyPath) ? readFileSync(historyPath, 'utf8') : '';
  const history = parseHistory(historyText);
  const report: MonitorReport = {
    asOf,
    generatedAt: now.toISOString(),
    seeds,
    ...(resolved.steppedBackFrom ? { steppedBackFrom: resolved.steppedBackFrom } : {}),
    dailyFallbackMonths,
    candidates: [trend.summary, carry.summary].map((s) => withDirection(s, history, asOf)),
    combination: {
      id: 'combo-50-50',
      live: seriesWindowSummary(combined, trend.daily, carry.daily, windows.live),
      ...(windows.post
        ? { post: seriesWindowSummary(combined, trend.daily, carry.daily, windows.post) }
        : {}),
    },
  };
  const mdPath = writeOutput(outDir, `${asOf}.md`, renderMarkdown(report));
  writeOutput(outDir, `${asOf}.json`, `${JSON.stringify(report, null, 2)}\n`);
  writeOutput(outDir, 'history.csv', upsertHistory(historyText, historyRows(report)));
  const lines = summaryLines(report);
  for (const line of lines) log(line);
  log(`report → ${mdPath}`);

  if (argv.includes('--telegram')) {
    try {
      await sendSummaryToTelegram({
        text: lines.join('\n'),
        envFile: optionValue(argv, '--env-file'),
        log,
      });
    } catch (error) {
      log(`telegram: send failed (${(error as Error).message})`);
      return 1;
    }
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${(error as Error).stack ?? (error as Error).message}\n`);
    process.exitCode = 2;
  },
);
