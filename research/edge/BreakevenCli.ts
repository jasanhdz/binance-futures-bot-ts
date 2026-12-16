/**
 * research:analyze:breakeven — forward price paths of signals after an execution latency:
 * MFE/MAE per horizon, and gross vs net expectancy for the (approximated) micro exit
 * policy and for fixed-horizon exits, with day-block bootstrap CIs.
 */
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { COST_SENSITIVITY_BPS } from '../lib/costs';
import { median, mean } from '../lib/stats';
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

const HELP = `
Usage: npm run research:analyze:breakeven -- --signals <file.jsonl> [options]

For each signal: taker entry at decision + latency (aggressor-side price from public
aggTrades), path profile from the entry reference (MFE/MAE/return per horizon), and exits
with the price-only MICRO_APPROX policy and fixed horizons. Writes breakeven.md and
breakeven-trades.csv / breakeven-paths.csv to --out-dir. Offline: needs aggTrades
(and fundingRate) in the cache.

Options:
  --latencies <list>   execution latencies (default 500ms,1s,2s,5s)
  --horizons <list>    profile/fixed-exit horizons (default 15s,30s,1m,2m,5m,15m,30m,60m)
  --name <name>        output file prefix (default breakeven)
${COMMON_OPTIONS_HELP}`;

function main(argv: readonly string[]): number {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const options = commonOptions(argv);
  const name = optionValue(argv, '--name') ?? 'breakeven';
  const latencies = parseList(
    optionValue(argv, '--latencies'),
    [500, 1000, 2000, 5000],
    parseDuration,
  );
  const horizons = parseList(
    optionValue(argv, '--horizons'),
    ['15s', '30s', '1m', '2m', '5m', '15m', '30m', '60m'].map(parseDuration),
    parseDuration,
  );
  const policies: ExitPolicy[] = [
    { kind: 'MICRO_APPROX' },
    ...horizons.map((horizonMs): ExitPolicy => ({ kind: 'FIXED', horizonMs })),
  ];
  const loader = new TapeLoader(options.cacheDir);
  const funding = loadFunding(options.cacheDir, options.signals);
  const lookaheadMs = Math.max(...horizons, 360_000);
  const sections: string[] = [
    runHeader('Breakeven / forward paths', options, [
      `Latencies: ${latencies.map(formatDuration).join(', ')}; horizons: ${horizons.map(formatDuration).join(', ')}`,
      'gross = ref-to-ref (last trade, no spread, no fees); net = aggressor-side fills − fees − slippage − funding',
    ]),
  ];
  const tradeRows: Record<string, unknown>[] = [];
  const pathRows: Record<string, unknown>[] = [];
  for (const latencyMs of latencies) {
    const run = evaluateSignals(options.signals, {
      loader,
      config: { latencyMs, costs: options.costs, funding },
      policies,
      horizonsMs: horizons,
      lookaheadMs,
    });
    const evals = run.evaluations;
    sections.push(
      `## Latency ${formatDuration(latencyMs)}`,
      '',
      `Evaluated ${evals.length} signals; skipped ${JSON.stringify(run.skipped)}.`,
      `Entry slippage vs reference (fill − ref, signed against us): mean ${fmt(mean(evals.map((e) => (e.signal.side === 'LONG' ? 1 : -1) * ((e.entry.fillPrice - e.entry.refPrice) / e.entry.refPrice) * 1e4)))} bps.`,
      '',
      '### Path profile (from entry reference, no costs)',
      '',
    );
    const profileRows = horizons.map((h, index) => {
      const points = evals.map((e) => e.profile![index]);
      const ret = summarize(
        blocked(
          evals,
          (e) => e.signal.ts,
          (e) => e.profile![index].returnBps,
        ),
        options,
      );
      const mfe = points.map((p) => p.mfeBps);
      const mae = points.map((p) => p.maeBps);
      return [
        formatDuration(h),
        String(points.length),
        fmtCi(ret),
        fmt(ret.median),
        fmt(median(mfe)),
        fmt(mean(mfe)),
        fmt(median(mae)),
        fmt(mean(mae)),
        fmt((100 * mfe.filter((x) => x >= 12).length) / Math.max(1, mfe.length), 1),
        fmt((100 * mfe.filter((x) => x >= 20).length) / Math.max(1, mfe.length), 1),
      ];
    });
    sections.push(
      mdTable(
        [
          'horizon',
          'n',
          'return mean [95% CI]',
          'return median',
          'MFE median',
          'MFE mean',
          'MAE median',
          'MAE mean',
          '% MFE≥12',
          '% MFE≥20',
        ],
        profileRows,
      ),
      '',
      '### Exit policies (taker in/out)',
      '',
    );
    const policyRows = policies.map((policy, index) => {
      const trades = evals.map((e) => e.trades[index]);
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
      return [
        policyLabel(policy),
        String(trades.length),
        fmtCi(gross),
        fmt(mean(trades.map((t) => t.fillGrossBps))),
        fmtCi(net),
        fmt(net.profitFactor),
        fmt(100 * net.winRate, 1),
        fmt(gross.profitFactor),
        fmt(mean(trades.map((t) => t.holdMs)) / 1000, 0),
      ];
    });
    sections.push(
      mdTable(
        [
          'policy',
          'n',
          'gross mean [95% CI]',
          'fill-to-fill gross',
          'net mean [95% CI]',
          'net PF',
          'net win %',
          'gross PF',
          'mean hold s',
        ],
        policyRows,
      ),
      '',
    );
    const micro = evals.map((e) => e.trades[0]);
    const reasons = new Map<string, number[]>();
    for (const t of micro)
      reasons.set(t.exitReason, [...(reasons.get(t.exitReason) ?? []), t.netBps]);
    sections.push(
      '### MICRO_APPROX exit reasons',
      '',
      mdTable(
        ['reason', 'n', '%', 'net mean'],
        [...reasons.entries()]
          .sort((a, b) => b[1].length - a[1].length)
          .map(([reason, values]) => [
            reason,
            String(values.length),
            fmt((100 * values.length) / micro.length, 1),
            fmt(mean(values)),
          ]),
      ),
      '',
      '### Cost sensitivity (gross ref-to-ref minus a flat round-trip cost)',
      '',
    );
    const sensitivityRows = policies.map((policy, index) => {
      const trades = evals.map((e) => e.trades[index]);
      return [
        policyLabel(policy),
        ...COST_SENSITIVITY_BPS.map((cost) =>
          fmtCi(
            summarize(
              blocked(
                trades,
                (t) => t.decisionMs,
                (t) => t.grossBps - cost,
              ),
              options,
            ),
            1,
          ),
        ),
      ];
    });
    sections.push(
      mdTable(['policy', ...COST_SENSITIVITY_BPS.map((c) => `${c} bps`)], sensitivityRows),
      '',
    );
    for (const e of evals) {
      for (const t of e.trades) tradeRows.push({ latencyMs, source: e.signal.source, ...t });
      for (const p of e.profile ?? []) {
        pathRows.push({
          latencyMs,
          signalId: e.signal.id,
          symbol: e.signal.symbol,
          side: e.signal.side,
          decisionMs: e.signal.ts,
          horizonMs: p.horizonMs,
          returnBps: p.returnBps.toFixed(3),
          mfeBps: p.mfeBps.toFixed(3),
          maeBps: p.maeBps.toFixed(3),
        });
      }
    }
  }
  writeOutputs(options.outDir, {
    [`${name}.md`]: sections.join('\n'),
    [`${name}-trades.csv`]: toCsv(tradeRows),
    [`${name}-paths.csv`]: toCsv(pathRows),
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
