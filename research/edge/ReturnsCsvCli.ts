/**
 * research:analyze:returns — expectancy, PF, win rate and day-block bootstrap CI for a
 * column of per-trade returns in any CSV (e.g. reports/micro_exit_audit/*_trades.csv).
 */
import { readFileSync } from 'node:fs';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { summarizeReturns, utcDay } from '../lib/stats';
import { fmt, fmtCi, mdTable } from './runner';

const HELP = `
Usage: npm run research:analyze:returns -- --csv <file> --value-col <name> --time-col <name> [options]

Reads per-trade returns (bps) from a CSV and prints n, days, mean with a 95 % day-block
bootstrap CI, median, win rate and profit factor — overall and per --group-col.

Options:
  --csv <file>          input CSV with a header row (simple comma-separated, no quoted commas)
  --value-col <name>    column with the per-trade return in bps
  --time-col <name>     column with an epoch-ms timestamp (bootstrap blocks = UTC days)
  --group-col <name>    optional column to break results down by
  --offset <bps>        add this to every value (e.g. -4 to subtract extra cost)
  --seed <n>            bootstrap seed (default 1)
  --bootstrap <n>       iterations (default 2000)
  --help                show this help
`;

export function parseSimpleCsv(text: string): Record<string, string>[] {
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  const headers = lines[0].split(',');
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    return Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? '']));
  });
}

function main(argv: readonly string[]): number {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const csv = optionValue(argv, '--csv');
  const valueCol = optionValue(argv, '--value-col');
  const timeCol = optionValue(argv, '--time-col');
  if (!csv || !valueCol || !timeCol)
    throw new Error('--csv, --value-col and --time-col are required');
  const groupCol = optionValue(argv, '--group-col');
  const offset = Number(optionValue(argv, '--offset') ?? '0');
  const seed = Number(optionValue(argv, '--seed') ?? '1');
  const iterations = Number(optionValue(argv, '--bootstrap') ?? '2000');
  const rows = parseSimpleCsv(readFileSync(csv, 'utf8'))
    .map((row) => ({ row, value: Number(row[valueCol]) + offset, time: Number(row[timeCol]) }))
    .filter((r) => Number.isFinite(r.value) && Number.isFinite(r.time));
  const groups = new Map<string, typeof rows>([['ALL', rows]]);
  if (groupCol) {
    for (const r of rows) {
      const key = r.row[groupCol] || '(empty)';
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
  }
  const table = [...groups.entries()].map(([group, list]) => {
    const s = summarizeReturns(
      list.map((r) => ({ block: utcDay(r.time), value: r.value })),
      { seed, iterations },
    );
    return [
      group,
      String(s.n),
      String(s.days),
      fmtCi(s),
      fmt(s.median),
      fmt(100 * s.winRate, 1),
      fmt(s.profitFactor),
    ];
  });
  process.stdout.write(
    `${csv} — ${valueCol}${offset ? ` + (${offset})` : ''}\n\n` +
      mdTable(['group', 'n', 'days', 'mean [95% CI]', 'median', 'win %', 'PF'], table) +
      '\n',
  );
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 2;
  }
}
