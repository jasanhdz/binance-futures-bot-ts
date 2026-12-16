/**
 * research:simulate:maker — post-only entry simulation: fill rate, adverse selection and
 * net expectancy of maker entries (taker or maker exits) vs plain taker entries.
 */
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { grossReturnBps } from '../lib/costs';
import { mean, utcDay } from '../lib/stats';
import { type Entry, formatDuration, simulateExit, takerEntry } from './evaluate';
import { type FillRule, type PriceMode, makerOrder, simulateMakerFill } from './maker';
import {
  COMMON_OPTIONS_HELP,
  commonOptions,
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
import { TapeLoader, indexAtOrBefore } from './tape';

const HELP = `
Usage: npm run research:simulate:maker -- --signals <file.jsonl> [options]

Post-only entry at decision + latency, resting up to --rest seconds:
  price modes  TOUCH_PRICE (our side of the book at arrival: bid for LONG, ask for SHORT)
               LEVEL (the signal's S/R level; skipped when absent or marketable)
  fill rules   STRICT (a trade must print through the limit; conservative, no queue data)
               TOUCH  (a trade at the limit is enough; optimistic upper bound)
Exits at a fixed horizon from the fill: taker exit (aggressor-side price + slippage) or
an optimistic maker exit at the reference price. Adverse selection = forward return
(from arrival) of filled minus non-filled signals. Taker/taker on the same signals is
shown for comparison.

Options:
  --latency <dur>     order arrival latency (default 1s)
  --rest <list>       resting windows (default 5s,15s,30s,60s)
  --horizons <list>   exit horizons from fill (default 5m,15m,60m)
  --modes <list>      TOUCH_PRICE,LEVEL (default both)
  --rules <list>      STRICT,TOUCH (default both)
  --name <name>       output file prefix (default maker)
${COMMON_OPTIONS_HELP}`;

function main(argv: readonly string[]): number {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const options = commonOptions(argv);
  const name = optionValue(argv, '--name') ?? 'maker';
  const latencyMs = parseDuration(optionValue(argv, '--latency') ?? '1s');
  const rests = parseList(
    optionValue(argv, '--rest'),
    [5_000, 15_000, 30_000, 60_000],
    parseDuration,
  );
  const horizons = parseList(
    optionValue(argv, '--horizons'),
    [300_000, 900_000, 3_600_000],
    parseDuration,
  );
  const modes = parseList(
    optionValue(argv, '--modes'),
    ['TOUCH_PRICE', 'LEVEL'] as PriceMode[],
    (s) => s as PriceMode,
  );
  const rules = parseList(
    optionValue(argv, '--rules'),
    ['STRICT', 'TOUCH'] as FillRule[],
    (s) => s as FillRule,
  );
  const loader = new TapeLoader(options.cacheDir);
  const funding = loadFunding(options.cacheDir, options.signals);
  const config = { latencyMs, costs: options.costs, funding };
  const maxRest = Math.max(...rests);
  const maxHorizon = Math.max(...horizons);
  const ordered = [...options.signals].sort((a, b) =>
    a.symbol === b.symbol ? a.ts - b.ts : a.symbol.localeCompare(b.symbol),
  );
  const rows: string[][] = [];
  const csvRows: Record<string, unknown>[] = [];
  type Acc = {
    fwd: number[];
    filledFwd: number[];
    unfilledFwd: number[];
    postFill: { b: string; v: number }[];
    netMT: { b: string; v: number }[];
    netMM: { b: string; v: number }[];
    takerSame: { b: string; v: number }[];
    takerAll: { b: string; v: number }[];
    rejected: number;
    total: number;
  };
  const acc = new Map<string, Acc>();
  const key = (mode: string, rule: string, rest: number, horizon: number): string =>
    `${mode}|${rule}|${rest}|${horizon}`;
  let usable = 0;
  for (const signal of ordered) {
    const tape = loader.window(
      signal.symbol,
      signal.ts - 120_000,
      signal.ts + maxRest + maxHorizon + 600_000,
    );
    if (!tape) continue;
    const arrival = signal.ts + latencyMs;
    const refAt = (t: number): number | undefined => {
      const i = indexAtOrBefore(tape, t);
      return i >= 0 ? tape.price[i] : undefined;
    };
    const arrivalRef = refAt(arrival);
    if (
      arrivalRef === undefined ||
      tape.timeMs[tape.timeMs.length - 1] < arrival + maxRest + maxHorizon
    )
      continue;
    usable += 1;
    const taker = takerEntry(tape, signal, config);
    const block = utcDay(signal.ts);
    for (const horizon of horizons) {
      const fwd = grossReturnBps(signal.side, arrivalRef, refAt(arrival + horizon)!);
      const takerTrade = taker
        ? simulateExit(tape, signal, taker, { kind: 'FIXED', horizonMs: horizon }, config)
        : undefined;
      for (const mode of modes) {
        for (const rule of rules) {
          for (const rest of rests) {
            const k = key(mode, rule, rest, horizon);
            const a: Acc = acc.get(k) ?? {
              fwd: [],
              filledFwd: [],
              unfilledFwd: [],
              postFill: [],
              netMT: [],
              netMM: [],
              takerSame: [],
              takerAll: [],
              rejected: 0,
              total: 0,
            };
            acc.set(k, a);
            a.total += 1;
            if (takerTrade) a.takerAll.push({ b: block, v: takerTrade.netBps });
            const order = makerOrder(tape, signal, latencyMs, mode);
            if (!order) {
              a.rejected += 1;
              continue;
            }
            a.fwd.push(fwd);
            const fill = simulateMakerFill(tape, signal, order, rest, rule);
            if (!fill) {
              a.unfilledFwd.push(fwd);
              continue;
            }
            a.filledFwd.push(fwd);
            const entry: Entry = {
              decisionMs: signal.ts,
              index: fill.index,
              timeMs: fill.timeMs,
              fillPrice: fill.price,
              refPrice: fill.price,
              liquidity: 'MAKER',
            };
            const trade = simulateExit(
              tape,
              signal,
              entry,
              { kind: 'FIXED', horizonMs: horizon },
              config,
            );
            const exitRef = refAt(fill.timeMs + horizon);
            if (!trade || exitRef === undefined) continue;
            const post = grossReturnBps(signal.side, fill.price, exitRef);
            a.postFill.push({ b: block, v: post });
            a.netMT.push({ b: block, v: trade.netBps });
            a.netMM.push({ b: block, v: post - 2 * options.costs.makerFeeBps - trade.fundingBps });
            if (takerTrade) a.takerSame.push({ b: block, v: takerTrade.netBps });
          }
        }
      }
    }
  }
  const asBlocked = (xs: { b: string; v: number }[]): { block: string; value: number }[] =>
    xs.map((x) => ({ block: x.b, value: x.v }));
  for (const [k, a] of acc) {
    const [mode, rule, rest, horizon] = k.split('|');
    const eligible = a.total - a.rejected;
    const fillRate = eligible > 0 ? a.filledFwd.length / eligible : Number.NaN;
    const netMT = summarize(asBlocked(a.netMT), options);
    const netMM = summarize(asBlocked(a.netMM), options);
    const takerSame = summarize(asBlocked(a.takerSame), options);
    const takerAll = summarize(asBlocked(a.takerAll), options);
    const adverse = mean(a.filledFwd) - mean(a.unfilledFwd);
    rows.push([
      mode,
      rule,
      formatDuration(Number(rest)),
      formatDuration(Number(horizon)),
      `${eligible}/${a.total}`,
      fmt(100 * fillRate, 1),
      `${fmt(mean(a.filledFwd))} / ${fmt(mean(a.unfilledFwd))}`,
      fmt(adverse),
      fmtCi(netMT),
      fmtCi(netMM),
      fmtCi(takerSame),
      fmtCi(takerAll),
    ]);
    csvRows.push({
      mode,
      rule,
      restMs: rest,
      horizonMs: horizon,
      eligible,
      total: a.total,
      fillRate,
      filledFwd: mean(a.filledFwd),
      unfilledFwd: mean(a.unfilledFwd),
      adverseSelection: adverse,
      netMakerTaker: netMT.mean,
      netMakerTakerLow: netMT.ci.low,
      netMakerTakerHigh: netMT.ci.high,
      netMakerMaker: netMM.mean,
      netMakerMakerLow: netMM.ci.low,
      netMakerMakerHigh: netMM.ci.high,
      takerSameSignals: takerSame.mean,
      takerAll: takerAll.mean,
    });
  }
  const sections = [
    runHeader('Maker (post-only) entry simulation', options, [
      `Latency ${latencyMs} ms; ${usable} signals with tape coverage`,
      'fwd = ref return from order arrival to arrival + horizon (signal quality, no costs); filled / non-filled',
      'adverse selection = fwd(filled) − fwd(non-filled); negative = fills happen on the signals that go against us',
      'maker/maker is optimistic (exit at reference price, maker fee, no queue or miss risk)',
    ]),
    mdTable(
      [
        'mode',
        'rule',
        'rest',
        'horizon',
        'eligible/total',
        'fill %',
        'fwd filled / non-filled',
        'adverse sel.',
        'net maker→taker [CI]',
        'net maker→maker [CI]',
        'taker→taker same signals [CI]',
        'taker→taker all [CI]',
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
