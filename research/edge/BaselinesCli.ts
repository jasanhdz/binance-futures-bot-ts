/**
 * research:analyze:baselines — does the signal beat chance? Compares the signal with
 * RANDOM_SIDE, TIME_SHIFT and RANDOM_TIME controls on the same tape, per exit policy, using
 * a paired difference (signal − mean of its controls) bootstrapped by day.
 */
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { blockBootstrapCi, mean, utcDay } from '../lib/stats';
import { type BaselineKind, seededControls } from './baselines';
import { type ExitPolicy, policyLabel } from './evaluate';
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
import { type Signal } from './signal';
import { TapeLoader, indexAtOrBefore } from './tape';

const HELP = `
Usage: npm run research:analyze:baselines -- --signals <file.jsonl> [options]

Evaluates the signals and three control sets on the same public tape (taker entries after
--latency) and reports gross and net expectancy with day-block bootstrap CIs, plus the
paired difference signal − control. Verdict per control: the signal "beats" it only if
the 95 % CI of the gross difference is entirely above 0.

Controls:
  RANDOM_SIDE   same timestamps, random side (exact: average of both sides)
  TIME_SHIFT    same side, timestamps shifted by --shifts (default -60m,-30m,30m,60m)
  RANDOM_TIME   same symbol/side, --draws random times (default 5) in the same UTC hour on
                random days with data

Options:
  --latency <dur>      execution latency (default 1s)
  --horizons <list>    fixed-exit horizons (default 1m,5m,15m,60m); MICRO_APPROX always included
  --shifts <list>      TIME_SHIFT offsets (default -60m,-30m,30m,60m)
  --draws <n>          RANDOM_TIME draws per signal (default 5)
  --name <name>        output file prefix (default baselines)
${COMMON_OPTIONS_HELP}`;

const KINDS: BaselineKind[] = ['RANDOM_SIDE', 'TIME_SHIFT', 'RANDOM_TIME'];

function main(argv: readonly string[]): number {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const options = commonOptions(argv);
  const name = optionValue(argv, '--name') ?? 'baselines';
  const latencyMs = parseDuration(optionValue(argv, '--latency') ?? '1s');
  const horizons = parseList(
    optionValue(argv, '--horizons'),
    ['1m', '5m', '15m', '60m'].map(parseDuration),
    parseDuration,
  );
  const shifts = parseList(
    optionValue(argv, '--shifts'),
    [-3_600_000, -1_800_000, 1_800_000, 3_600_000],
    (s) => (s.startsWith('-') ? -parseDuration(s.slice(1)) : parseDuration(s)),
  );
  const draws = Number(optionValue(argv, '--draws') ?? '5');
  const policies: ExitPolicy[] = [
    { kind: 'MICRO_APPROX' },
    ...horizons.map((horizonMs): ExitPolicy => ({ kind: 'FIXED', horizonMs })),
  ];
  const loader = new TapeLoader(options.cacheDir);
  const funding = loadFunding(options.cacheDir, options.signals);
  const config = { latencyMs, costs: options.costs, funding };
  const lookaheadMs = Math.max(...horizons, 360_000);

  // Reference price for signals that lack one (needed to carry geometry to controls).
  const signals: Signal[] = options.signals.map((signal) => {
    if (signal.entryRef !== undefined) return signal;
    const tape = loader.window(signal.symbol, signal.ts - 60_000, signal.ts + 60_000);
    const index = tape ? indexAtOrBefore(tape, signal.ts) : -1;
    return tape && index >= 0 ? { ...signal, entryRef: tape.price[index] } : signal;
  });
  const primary = evaluateSignals(signals, { loader, config, policies, lookaheadMs });
  const evaluated = new Map(primary.evaluations.map((e) => [e.signal.id, e]));
  const daysBySymbol = new Map<string, string[]>();
  for (const symbol of new Set(signals.map((s) => s.symbol))) {
    const first = Math.min(...signals.map((s) => s.ts)) - 7 * 86_400_000;
    const last = Math.max(...signals.map((s) => s.ts)) + 7 * 86_400_000;
    const days: string[] = [];
    for (let t = first; t <= last; t += 86_400_000) {
      const day = utcDay(t);
      if (loader.hasDay(symbol, day)) days.push(day);
    }
    daysBySymbol.set(symbol, days);
  }

  const sections: string[] = [
    runHeader('Signal vs control baselines', options, [
      `Latency ${latencyMs} ms; TIME_SHIFT offsets ${shifts.map((s) => s / 60_000).join('/')} min; RANDOM_TIME ${draws} draws/signal`,
      `Signals evaluated: ${primary.evaluations.length}; skipped ${JSON.stringify(primary.skipped)}`,
    ]),
  ];
  const csvRows: Record<string, unknown>[] = [];
  const summaryRows: string[][] = [];
  for (const [policyIndex, policy] of policies.entries()) {
    const label = policyLabel(policy);
    const signalTrades = primary.evaluations.map((e) => e.trades[policyIndex]);
    const sGross = summarize(
      blocked(
        signalTrades,
        (t) => t.decisionMs,
        (t) => t.grossBps,
      ),
      options,
    );
    const sNet = summarize(
      blocked(
        signalTrades,
        (t) => t.decisionMs,
        (t) => t.netBps,
      ),
      options,
    );
    summaryRows.push([
      label,
      'SIGNAL',
      String(sGross.n),
      fmtCi(sGross),
      fmtCi(sNet),
      fmt(sNet.profitFactor),
      '—',
      '—',
    ]);
  }
  for (const kind of KINDS) {
    const controls = seededControls(
      [...evaluated.values()].map((e) => e.signal),
      kind,
      options.seed,
      daysBySymbol,
      draws,
      shifts,
    );
    const flat = [...controls.values()].flat();
    const run = evaluateSignals(flat, { loader, config, policies, lookaheadMs });
    const byParent = new Map<string, (typeof run.evaluations)[number][]>();
    for (const e of run.evaluations) {
      const parent = e.signal.id.slice(0, e.signal.id.lastIndexOf('/'));
      byParent.set(parent, [...(byParent.get(parent) ?? []), e]);
    }
    for (const [policyIndex, policy] of policies.entries()) {
      const label = policyLabel(policy);
      const controlTrades = run.evaluations.map((e) => e.trades[policyIndex]);
      const cGross = summarize(
        blocked(
          controlTrades,
          (t) => t.decisionMs,
          (t) => t.grossBps,
        ),
        options,
      );
      const cNet = summarize(
        blocked(
          controlTrades,
          (t) => t.decisionMs,
          (t) => t.netBps,
        ),
        options,
      );
      // Paired differences: signal minus the mean of its own controls.
      const diffs: { block: string; value: number }[] = [];
      for (const [id, e] of evaluated) {
        const own = byParent.get(id);
        if (!own || own.length === 0) continue;
        const controlMean = mean(own.map((c) => c.trades[policyIndex].grossBps));
        diffs.push({
          block: utcDay(e.signal.ts),
          value: e.trades[policyIndex].grossBps - controlMean,
        });
      }
      const diff = blockBootstrapCi(diffs, { seed: options.seed, iterations: options.iterations });
      const verdict = diff.low > 0 ? 'SUPERA' : diff.high < 0 ? 'PEOR' : 'NO DISTINGUIBLE';
      summaryRows.push([
        label,
        kind,
        String(cGross.n),
        fmtCi(cGross),
        fmtCi(cNet),
        fmt(cNet.profitFactor),
        `${fmt(diff.estimate)} [${fmt(diff.low)}, ${fmt(diff.high)}] (n=${diffs.length})`,
        verdict,
      ]);
      csvRows.push({
        policy: label,
        control: kind,
        controlN: cGross.n,
        controlGross: cGross.mean,
        controlGrossLow: cGross.ci.low,
        controlGrossHigh: cGross.ci.high,
        controlNet: cNet.mean,
        diffGross: diff.estimate,
        diffLow: diff.low,
        diffHigh: diff.high,
        verdict,
      });
    }
  }
  summaryRows.sort(
    (a, b) => a[0].localeCompare(b[0]) || (a[1] === 'SIGNAL' ? -1 : b[1] === 'SIGNAL' ? 1 : 0),
  );
  sections.push(
    mdTable(
      [
        'policy',
        'set',
        'n',
        'gross mean [95% CI]',
        'net mean [95% CI]',
        'net PF',
        'signal − control gross [95% CI]',
        'verdict (gross)',
      ],
      summaryRows,
    ),
    '',
  );
  writeOutputs(options.outDir, {
    [`${name}.md`]: sections.join('\n'),
    [`${name}.csv`]: toCsv(csvRows),
  });
  process.stdout.write(`${sections.join('\n')}\nwritten to ${options.outDir}\n`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
  process.exitCode = 2;
}
