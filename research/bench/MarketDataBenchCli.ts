/**
 * `npm run bench:market-data -- [--minutes 10] [--symbols 11] [--max-levels 1000] [--json]`
 *
 * Offline synthetic replay of depth diffs + aggTrades through the market-data and micro
 * evaluation path; prints processing CPU per simulated minute and retained heap. Profile with
 * `npm run bench:market-data:profile` (writes a .cpuprofile under the OS tmp dir).
 */
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { DEFAULT_BENCH_OPTIONS, runMarketDataBench } from './MarketDataBench';

const HELP = `
Usage: npm run bench:market-data -- [options]

Synthetic market-data replay benchmark (offline: no network, no disk outside the OS tmp dir).

Options:
  --minutes <n>      Simulated minutes (default ${DEFAULT_BENCH_OPTIONS.minutes})
  --symbols <n>      Symbols (default ${DEFAULT_BENCH_OPTIONS.symbols})
  --diff-hz <n>      Depth diffs per second per symbol (default ${DEFAULT_BENCH_OPTIONS.diffHz})
  --trades <n>       Mean aggTrades per second per symbol (default ${DEFAULT_BENCH_OPTIONS.tradesPerSecond})
  --max-levels <n>   Order-book levels kept per side (default: component default)
  --seed <n>         PRNG seed (default ${DEFAULT_BENCH_OPTIONS.seed})
  --json             Print the result as JSON
`;

function numberOption(argv: readonly string[], name: string): number | undefined {
  const value = optionValue(argv, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
  return parsed;
}

async function main(argv: readonly string[]): Promise<void> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return;
  }
  const defined = <T>(value: T | undefined, fallback: T): T => value ?? fallback;
  const result = await runMarketDataBench({
    minutes: defined(numberOption(argv, '--minutes'), DEFAULT_BENCH_OPTIONS.minutes),
    symbols: defined(numberOption(argv, '--symbols'), DEFAULT_BENCH_OPTIONS.symbols),
    diffHz: defined(numberOption(argv, '--diff-hz'), DEFAULT_BENCH_OPTIONS.diffHz),
    tradesPerSecond: defined(numberOption(argv, '--trades'), DEFAULT_BENCH_OPTIONS.tradesPerSecond),
    seed: defined(numberOption(argv, '--seed'), DEFAULT_BENCH_OPTIONS.seed),
    bookMaxLevelsPerSide: numberOption(argv, '--max-levels'),
  });
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const gcNote = (globalThis as { gc?: unknown }).gc
    ? ''
    : ' (run node with --expose-gc for a post-GC figure)';
  const lines = [
    `simulated: ${result.simulatedMinutes} min, ${result.options.symbols} symbols @ ${result.options.diffHz} Hz`,
    `events: ${result.diffsApplied} diffs, ${result.tradesApplied} trades, ${result.evaluations} evaluations, ${result.signalsTracked} signals`,
    `cpu: ${result.processingCpuMs} ms total, ${result.cpuMsPerSimulatedMinute} ms per simulated minute`,
    `heap after GC: ${result.heapUsedMb} MB${gcNote}`,
    `book levels per side: max ${result.maxBookLevelsPerSide} (generator reference ${result.generatorBookLevelsPerSide}); unhealthy books: ${result.unhealthyBooks}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`);
  process.exitCode = 1;
});
