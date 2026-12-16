/** Reports shadow-signal outcomes recorded by the bot (journals or the SQLite store). */
import * as fs from 'fs';
import * as path from 'path';
import { defaultRuntimePaths } from '../../src/config/paths';
import { MicroBurstOutcomeJournal } from '../../src/strategies/micro-burst/telemetry/MicroBurstOutcomeJournal';
import { MicroBurstStorage } from '../../src/strategies/micro-burst/telemetry/MicroBurstStorage';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { analyzeMicroBurstProspective } from './MicroBurstProspectiveAnalyzer';

const HELP = `
Usage: npm run research:analyze:signals -- [options]

Prospective analysis of Micro Burst shadow signals and their simulated outcomes as
recorded by the running bot. Reads the JSONL journals under <logs-dir>/micro-burst, or
the official SQLite store when --database and --archive-dir are both given. Prints a
text report. Offline, read-only.

Options:
  --logs-dir <dir>       Bot logs directory (default: logs).
  --signals-dir <dir>    Signal journal (default: <logs-dir>/micro-burst/shadow-signals).
  --outcomes-dir <dir>   Outcome journal (default: <logs-dir>/micro-burst/shadow-outcomes).
  --database <path>      Micro Burst SQLite store (official cohort analysis).
  --archive-dir <dir>    Trade archive used with --database.
  --cohort <id>          Restrict to one cohort (SQLite mode).
  --seed <n>             Bootstrap seed (default: 1).
  -h, --help             Show this help.
`;

const argv = process.argv.slice(2);
if (wantsHelp(argv)) {
  printHelp(HELP);
  process.exit(0);
}
const argument = (name: string): string | undefined => optionValue(argv, name);
const logsDir = argument('--logs-dir') ?? defaultRuntimePaths().logsDir;
const signalsDir = argument('--signals-dir') ?? path.join(logsDir, 'micro-burst/shadow-signals');
const outcomesDir =
  argument('--outcomes-dir') ?? path.join(logsDir, 'micro-burst/shadow-outcomes');
const seed = Number(argument('--seed') ?? '1');
const databasePath = argument('--database');
const archivePath = argument('--archive-dir');
const cohortId = argument('--cohort');
const outcomeJournal = new MicroBurstOutcomeJournal(outcomesDir);
const storage =
  databasePath && archivePath ? new MicroBurstStorage({ databasePath, archivePath }) : undefined;
const signalReconciliation = storage?.loadSignalReconciliation(cohortId);
const selectedOutcomeReconciliation = storage?.loadOutcomeReconciliation(cohortId);
const selectedCohort = cohortId;
const selectedSymbols = new Set(
  [...(signalReconciliation?.signals ?? []), ...(selectedOutcomeReconciliation?.outcomes ?? [])]
    .map((row) => row.symbol)
    .filter((symbol): symbol is string => typeof symbol === 'string'),
);
const requiredFeedGapCount = storage?.countRequiredFeedGaps(selectedSymbols) ?? 0;
const unknownLegacyGapCount = storage?.countUnknownLegacyGaps(selectedSymbols) ?? 0;

const report = analyzeMicroBurstProspective({
  signals: storage ? signalReconciliation!.signals : loadJsonl(signalsDir),
  outcomes: storage ? selectedOutcomeReconciliation!.outcomes : outcomeJournal.loadAll(),
  seed: Number.isFinite(seed) ? seed : 1,
  archiveTrades: storage
    ? (symbol, fromMs, toMs) => storage.queryArchivedTrades(symbol, fromMs, toMs) as any
    : undefined,
  unresolvedOutcomeIds: selectedOutcomeReconciliation?.unresolvedOutcomeIds,
  official: Boolean(storage),
  cohortId: selectedCohort,
  availableCohorts: storage?.listCohortIds(),
  sqliteInconsistencyIds: [
    ...(signalReconciliation?.inconsistentSignalIds ?? []),
    ...(selectedOutcomeReconciliation?.inconsistentOutcomeIds ?? []),
  ],
  requiredFeedGapCount,
  unknownLegacyGapCount,
  malformedJournal: outcomeJournal.getHealth(),
});
console.log(report.text);
storage?.close();

function loadJsonl(directory: string): Record<string, unknown>[] {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((file) => file.endsWith('.jsonl'))
    .sort()
    .flatMap((file) =>
      fs
        .readFileSync(path.join(directory, file), 'utf8')
        .split('\n')
        .flatMap((line) => {
          if (!line.trim()) return [];
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        }),
    );
}
