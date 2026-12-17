/**
 * `npm run ops:shadow:weekly` — short weekly summary (Spanish) of the three shadow
 * portfolios (trend-ensemble, funding-xs, combo H6) from `<data-dir>/`, with tracking against
 * the frozen research engine on the public data.binance.vision cache. Offline by default.
 * Writes `<data-dir>/reports/weekly/YYYY-Www.md` and `.json`; optional Telegram.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { loadData } from '../backtest/data';
import { DATA_FROM, U12 } from '../backtest/frozenCandidates';
import { downloadMonitorData } from '../monitor/monitorData';
import { sendReportToTelegram } from '../monitor/telegram';
import {
  buildWeeklySummary,
  formatWeeklyMarkdown,
  formatWeeklyShort,
  lastCompleteWeek,
  parseIsoWeek,
  withBotFunding,
} from './weeklyShadowSummary';

const HELP = `
Usage: npm run ops:shadow:weekly -- [options]

Short weekly summary of the shadow paper portfolios — trend-ensemble (ens-1d-LS),
funding-xs (xs-7d-r1d) and the pre-registered combination (H6) — read from the bot's
data_dir: return of the ISO week and since the start, max drawdown, gross/net exposure,
funding paid/received, costs, tracking vs the frozen research engine over the same days,
and a plain-language status ("sigue al backtest" / "desvío — revisar").

Options:
  --data-dir <dir>    bot runtime.data_dir (default data)
  --week <YYYY-Www>   ISO week (default: the last complete week, Monday-Sunday UTC)
  --cache-dir <dir>   public data cache (default research/data/cache/binance-public)
  --download          download missing public archives first (data.binance.vision, no keys)
  --no-research       skip the tracking against research
  --out-dir <dir>     where to write YYYY-Www.md/.json (default <data-dir>/reports/weekly)
  --telegram          send the short summary to the Telegram REPORTS channel
                      (TELEGRAM_REPORTS_BOT_TOKEN/TELEGRAM_REPORTS_CHAT_ID; falls back to
                      the alerts bot TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID)
  --env-file <path>   secrets file for --telegram (default .env at the repo root)
  --help              show this help

Never contacts Binance. Without --download it reads the cache only; days whose public data
is not there yet are reported as not compared. Funding of the current month (only published
monthly) is taken from the bot's own public-REST cache in <data-dir>.
Exit code: 0 ok, 2 when a portfolio diverges from research, 1 on errors.
`;

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`);
}

export async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const dataDir = resolve(optionValue(argv, '--data-dir') ?? 'data');
  const weekArg = optionValue(argv, '--week');
  const week = weekArg ? parseIsoWeek(weekArg) : lastCompleteWeek(Date.now());
  const outDir = resolve(optionValue(argv, '--out-dir') ?? join(dataDir, 'reports', 'weekly'));
  const notes: string[] = [];

  let data;
  let trackingNote: string | undefined;
  if (argv.includes('--no-research')) trackingNote = 'Seguimiento omitido (--no-research).';
  else {
    const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
    // One more day: the targets of the last day execute at the next open.
    const toDay = new Date(week.toMs + 86_400_000).toISOString().slice(0, 10);
    if (argv.includes('--download')) {
      log(`downloading missing public archives up to ${toDay.slice(0, 7)} into ${cacheDir}`);
      await downloadMonitorData({
        cacheDir,
        symbols: U12,
        fromMonth: DATA_FROM.slice(0, 7),
        asOf: toDay.slice(0, 7),
        log,
      });
    }
    if (!existsSync(cacheDir)) {
      trackingNote = `Sin caché pública en ${cacheDir}: ejecuta con --download.`;
    } else {
      log(`loading public data ${DATA_FROM} → ${toDay}`);
      const loaded = loadData(cacheDir, U12, DATA_FROM, toDay, { dailyKlinesFallback: true });
      const extended = withBotFunding(loaded, dataDir);
      data = extended.data;
      if (extended.added > 0)
        notes.push(
          `${extended.added} eventos de funding posteriores al último archivo mensual público se tomaron de la caché REST pública del bot.`,
        );
    }
  }
  const summary = buildWeeklySummary({
    dataDir,
    week,
    data,
    trackingNote,
    notes,
    generatedAt: new Date().toISOString(),
  });
  const short = formatWeeklyShort(summary);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${week.id}.md`), formatWeeklyMarkdown(summary));
  writeFileSync(join(outDir, `${week.id}.json`), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${short}\n`);
  log(`wrote ${join(outDir, `${week.id}.md`)} and .json`);
  if (argv.includes('--telegram')) {
    try {
      // Reports channel (TELEGRAM_REPORTS_*, falling back to the alerts bot) via TelegramChannels.
      await sendReportToTelegram({
        text: short,
        envFile: optionValue(argv, '--env-file'),
        log,
        what: 'weekly summary',
      });
    } catch (error) {
      log(`telegram: send failed (${(error as Error).message})`);
      return 1;
    }
  }
  return summary.portfolios.some((p) => p.status === 'DESVIO') ? 2 : 0;
}

if (require.main === module)
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`);
      process.exitCode = 1;
    },
  );
