/**
 * `npm run ops:testnet:report -- --config config/bot.testnet-live.yaml [--since ISO]`
 *
 * Read-only: grades the testnet validation checklist from the JSON logs in
 * `logging.dir`. Never contacts Binance and never needs secrets (the config is
 * validated without them). Exit code 1 when any item FAILs.
 */
import { loadConfig, readFlag, resolveConfigPath } from '../config/loadConfig';
import { runtimePaths } from '../config/paths';
import { evaluateSession, faultsSeen, formatReport, readLogEntries } from './TestnetSessionReport';

export const REPORT_HELP = `Usage: npm run ops:testnet:report -- [options]

Prints a PASS / FAIL / NOT-SEEN table for each item of the testnet validation
checklist (docs/TESTNET_VALIDATION.md), read from the bot's JSON log files in
logging.dir (history-YYYY-MM-DD.log). Read-only and offline.

Options:
  --config <path>   YAML config (default: $BOT_CONFIG or config/bot.yaml)
  --since <ISO>     only lines at or after this instant, e.g. 2026-12-16T10:00:00Z
  --logs-dir <dir>  read this directory instead of the config's logging.dir
  --help            show this help`;

export function runSessionReport(argv: readonly string[]): { text: string; failed: boolean } {
  const { config } = loadConfig({ path: resolveConfigPath(argv) });
  const since = readFlag(argv, '--since');
  const sinceMs = since === undefined ? undefined : Date.parse(since);
  if (sinceMs !== undefined && !Number.isFinite(sinceMs))
    throw new Error(`--since must be an ISO date/time, got "${since}"`);
  const logsDir = readFlag(argv, '--logs-dir') ?? runtimePaths(config).logsDir;
  const entries = readLogEntries(logsDir, sinceMs);
  const results = evaluateSession(entries, {
    maxUnprotectedMs: config.execution.max_unprotected_ms,
  });
  return {
    text: formatReport(results, {
      logsDir,
      since,
      lines: entries.length,
      faults: faultsSeen(entries),
    }),
    failed: results.some((r) => r.status === 'FAIL'),
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) console.log(REPORT_HELP);
  else
    try {
      const { text, failed } = runSessionReport(argv);
      console.log(text);
      if (failed) process.exitCode = 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
}
