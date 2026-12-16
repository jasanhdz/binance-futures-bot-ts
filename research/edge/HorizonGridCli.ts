/**
 * research:analyze:horizons — longer holding variants: every cell of a PRE-DECLARED grid of
 * horizon × stop × target (bps from the entry fill), all reported, with a multiple-testing
 * note. Taker entry and exits.
 */
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { multipleTestingNote } from '../lib/stats';
import { type ExitPolicy, formatDuration, policyLabel } from './evaluate';
import {
  COMMON_OPTIONS_HELP,
  blocked,
  commonOptions,
  evaluateSignals,
  fmt,
  fmtCi,
  loadFunding,
  mdTable,
  parseDuration,
  parseList,
  runHeader,
  summarize,
  toCsv,
  writeOutputs,
} from './runner';
import { TapeLoader } from './tape';

/** Grid pre-declared in docs/research/reports/2026-12-micro-burst-edge-v1.md before running. */
export const DEFAULT_GRID = Object.freeze({
  horizonsMs: [900_000, 1_800_000, 3_600_000],
  stopsBps: [10, 20, 40, 80],
  targetsBps: [10, 20, 40, 80, null] as (number | null)[],
});

const HELP = `
Usage: npm run research:analyze:horizons -- --signals <file.jsonl> [options]

Evaluates EVERY cell of the grid horizon × stop × target (taker entry after --latency,
stop/target in bps from the fill, exit at the horizon otherwise) and reports gross and
net expectancy with day-block bootstrap CIs. All cells are printed — the best cell is
biased upwards by selection and is not evidence on its own.

Default (pre-declared) grid: horizons 15m,30m,60m × stops 10,20,40,80 bps × targets
10,20,40,80 bps or none = 60 cells.

Options:
  --latency <dur>     execution latency (default 1s)
  --horizons <list>   override horizons
  --stops <list>      override stops (bps)
  --targets <list>    override targets (bps; "none" for no target)
  --name <name>       output file prefix (default horizons)
${COMMON_OPTIONS_HELP}`;

function main(argv: readonly string[]): number {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const options = commonOptions(argv);
  const name = optionValue(argv, '--name') ?? 'horizons';
  const latencyMs = parseDuration(optionValue(argv, '--latency') ?? '1s');
  const horizons = parseList(
    optionValue(argv, '--horizons'),
    DEFAULT_GRID.horizonsMs,
    parseDuration,
  );
  const stops = parseList(optionValue(argv, '--stops'), DEFAULT_GRID.stopsBps, Number);
  const targets = parseList(optionValue(argv, '--targets'), DEFAULT_GRID.targetsBps, (s) =>
    s === 'none' ? null : Number(s),
  );
  const policies: ExitPolicy[] = [];
  for (const horizonMs of horizons) {
    for (const stopBps of stops) {
      for (const targetBps of targets)
        policies.push({ kind: 'STOP_TARGET', horizonMs, stopBps, targetBps });
    }
  }
  const loader = new TapeLoader(options.cacheDir);
  const funding = loadFunding(options.cacheDir, options.signals);
  const run = evaluateSignals(options.signals, {
    loader,
    config: { latencyMs, costs: options.costs, funding },
    policies,
    lookaheadMs: Math.max(...horizons),
  });
  const rows: string[][] = [];
  const csvRows: Record<string, unknown>[] = [];
  let positiveLower = 0;
  for (const [index, policy] of policies.entries()) {
    const trades = run.evaluations.map((e) => e.trades[index]);
    const gross = summarize(
      blocked(
        trades,
        (t) => t.decisionMs,
        (t) => t.grossBps,
      ),
      options,
    );
    const net = summarize(
      blocked(
        trades,
        (t) => t.decisionMs,
        (t) => t.netBps,
      ),
      options,
    );
    if (net.ci.low > 0) positiveLower += 1;
    const p = policy as Extract<ExitPolicy, { kind: 'STOP_TARGET' }>;
    const stopShare =
      trades.filter((t) => t.exitReason === 'STOP').length / Math.max(1, trades.length);
    const targetShare =
      trades.filter((t) => t.exitReason === 'TARGET').length / Math.max(1, trades.length);
    rows.push([
      formatDuration(p.horizonMs),
      String(p.stopBps),
      p.targetBps === null ? 'none' : String(p.targetBps),
      String(trades.length),
      fmtCi(gross),
      fmtCi(net),
      fmt(net.profitFactor),
      fmt(100 * net.winRate, 1),
      `${fmt(100 * stopShare, 0)}/${fmt(100 * targetShare, 0)}`,
    ]);
    csvRows.push({
      policy: policyLabel(policy),
      horizonMs: p.horizonMs,
      stopBps: p.stopBps,
      targetBps: p.targetBps ?? 'none',
      n: trades.length,
      grossMean: gross.mean,
      grossLow: gross.ci.low,
      grossHigh: gross.ci.high,
      netMean: net.mean,
      netLow: net.ci.low,
      netHigh: net.ci.high,
      netPf: net.profitFactor,
      netWinRate: net.winRate,
      stopShare,
      targetShare,
    });
  }
  const sections = [
    runHeader('Horizon × stop × target grid', options, [
      `Latency ${latencyMs} ms; ${run.evaluations.length} signals evaluated; skipped ${JSON.stringify(run.skipped)}`,
      `Cells with net CI lower bound > 0: ${positiveLower} of ${policies.length}`,
      multipleTestingNote(policies.length),
    ]),
    mdTable(
      [
        'horizon',
        'stop bps',
        'target bps',
        'n',
        'gross mean [95% CI]',
        'net mean [95% CI]',
        'net PF',
        'net win %',
        '% stop / % target',
      ],
      rows,
    ),
    '',
  ].join('\n');
  writeOutputs(options.outDir, { [`${name}.md`]: sections, [`${name}.csv`]: toCsv(csvRows) });
  process.stdout.write(`${sections}\nwritten to ${options.outDir}\n`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
  process.exitCode = 2;
}
