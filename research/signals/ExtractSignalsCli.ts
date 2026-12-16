/**
 * research:data:signals — build a generic signal file (JSONL of `Signal`) either from what
 * the bot recorded (shadow signals + black-box ENTRY_INTENTs) or from the approx-v1
 * kline-based approximation of the micro-burst trigger.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { DEFAULT_CACHE_DIR, type Kline, dayRange, loadKlinesDay } from '../data/binance-public';
import { type Signal, writeSignals } from '../edge/signal';
import { utcDay } from '../lib/stats';
import { generateApproxSignals } from './MicroApproxSignals';
import { loadBlackboxSignals, loadShadowSignals, mergeSignalSources } from './RecordedSignals';

const HELP = `
Usage:
  npm run research:data:signals -- --source recorded --out <file.jsonl> [--shadow-dir <dir>] [--blackbox-dir <dir>]
  npm run research:data:signals -- --source approx --out <file.jsonl> --symbols <A,B> --from <day> --to <day> [--cache-dir <dir>]

Writes one JSON signal per line: {id, source, symbol, ts, side, entryRef?, stopPrice?,
targetPrice?, stopBps?, targetBps?, levelPrice?, tags?}. Reads local files only.

recorded  Micro-burst ENTRY_INTENTs the bot logged:
          --shadow-dir    logs/micro-burst/shadow-signals of a bot checkout
          --blackbox-dir  directory of black-box decision JSONL(.gz) files, ideally
                          pre-filtered with: zcat f.gz | grep '"decision":"ENTRY_INTENT"' | grep MICRO_BURST
          Fixture records (timestamps before 2023) are discarded; duplicates within 15 s
          across sources are merged (shadow signals win).
approx    approx-v1: kline-only APPROXIMATION of the micro trigger (pivot S/R on 5m,
          touch + green/red reaction candle, momentum and taker flow from 1m klines, BTC
          conflict filter). Needs 1m klines in the cache (research:data:download).
          --symbols, --from, --to, --cache-dir (default research/data/cache/binance-public)

  --help  show this help
`;

function summarize(signals: readonly Signal[]): string {
  const bySymbol = new Map<string, number>();
  const days = new Set<string>();
  for (const s of signals) {
    bySymbol.set(s.symbol, (bySymbol.get(s.symbol) ?? 0) + 1);
    days.add(utcDay(s.ts));
  }
  const sortedDays = [...days].sort();
  return (
    `${signals.length} signals, ${days.size} days (${sortedDays[0] ?? '-'} → ${sortedDays[sortedDays.length - 1] ?? '-'})\n` +
    [...bySymbol.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([symbol, n]) => `  ${symbol}: ${n}`)
      .join('\n')
  );
}

function loadKlinesRange(cacheDir: string, symbol: string, from: string, to: string): Kline[] {
  const out: Kline[] = [];
  for (const day of dayRange(from, to)) {
    const klines = loadKlinesDay(cacheDir, symbol, day);
    if (klines) out.push(...klines);
  }
  return out.sort((a, b) => a.openTimeMs - b.openTimeMs);
}

function main(argv: readonly string[]): number {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const source = optionValue(argv, '--source');
  const out = optionValue(argv, '--out');
  if (!out) throw new Error('--out is required');
  let signals: Signal[];
  if (source === 'recorded') {
    const shadowDir = optionValue(argv, '--shadow-dir');
    const blackboxDir = optionValue(argv, '--blackbox-dir');
    const shadow = shadowDir && existsSync(shadowDir) ? loadShadowSignals(shadowDir) : [];
    const blackbox = blackboxDir && existsSync(blackboxDir) ? loadBlackboxSignals(blackboxDir) : [];
    process.stdout.write(
      `shadow-signals: ${shadow.length}; blackbox ENTRY_INTENT: ${blackbox.length}\n`,
    );
    signals = mergeSignalSources([shadow, blackbox]);
  } else if (source === 'approx') {
    const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
    const from = optionValue(argv, '--from');
    const to = optionValue(argv, '--to');
    const symbols = (optionValue(argv, '--symbols') ?? '').split(',').filter(Boolean);
    if (!from || !to || symbols.length === 0)
      throw new Error('--symbols, --from and --to are required');
    const btc = loadKlinesRange(cacheDir, 'BTCUSDT', from, to);
    signals = [];
    for (const symbol of symbols) {
      const klines = symbol === 'BTCUSDT' ? btc : loadKlinesRange(cacheDir, symbol, from, to);
      signals.push(...generateApproxSignals(symbol, klines, btc.length > 0 ? btc : undefined));
    }
    signals.sort((a, b) => a.ts - b.ts);
  } else {
    throw new Error('--source must be recorded or approx');
  }
  mkdirSync(dirname(out), { recursive: true });
  writeSignals(out, signals);
  process.stdout.write(`${summarize(signals)}\nwritten to ${out}\n`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exitCode = 2;
}
