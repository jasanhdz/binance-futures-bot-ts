/**
 * Batch evaluation of signal lists over the public-data cache, plus shared option parsing
 * and formatting for the edge CLIs (breakeven, baselines, maker, horizons).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CACHE_DIR, loadFundingRates, monthRange } from '../data/binance-public';
import { type CostModel, DEFAULT_COST_MODEL, type FundingEvent } from '../lib/costs';
import { type BlockedValue, type ReturnSummary, summarizeReturns, utcDay } from '../lib/stats';
import { optionValue } from '../shared/cli';
import {
  type Entry,
  type EvalConfig,
  type ExitPolicy,
  type HorizonPoint,
  type TradeResult,
  pathProfile,
  simulateExit,
  takerEntry,
} from './evaluate';
import { type Signal, readSignals, toEpisodes } from './signal';
import { type Tape, type TapeLoader } from './tape';

export interface SignalEvaluation {
  readonly signal: Signal;
  readonly entry: Entry;
  readonly profile?: HorizonPoint[];
  readonly trades: TradeResult[];
}

export interface EvaluationRun {
  readonly evaluations: SignalEvaluation[];
  readonly skipped: Record<string, number>;
}

/** Funding events per symbol for the months spanned by the signals. */
export function loadFunding(
  cacheDir: string,
  signals: readonly Signal[],
): Map<string, FundingEvent[]> {
  const funding = new Map<string, FundingEvent[]>();
  if (signals.length === 0) return funding;
  const first = utcDay(Math.min(...signals.map((s) => s.ts)));
  const last = utcDay(Math.max(...signals.map((s) => s.ts)) + 86_400_000);
  const months = monthRange(first, last);
  for (const symbol of new Set(signals.map((s) => s.symbol))) {
    funding.set(
      symbol,
      loadFundingRates(cacheDir, symbol, months).map((row) => ({
        timeMs: row.timeMs,
        rate: row.rate,
      })),
    );
  }
  return funding;
}

/**
 * Evaluates every signal: taker entry after the latency, optional path profile and one
 * trade per exit policy. Signals without tape coverage are counted in `skipped`.
 */
export function evaluateSignals(
  signals: readonly Signal[],
  options: {
    loader: TapeLoader;
    config: EvalConfig;
    policies: readonly ExitPolicy[];
    horizonsMs?: readonly number[];
    /** Longest forward window needed (ms). */
    lookaheadMs: number;
    /** Custom entry (e.g. maker); defaults to the taker entry. */
    entryFn?: (tape: Tape, signal: Signal) => Entry | undefined;
  },
): EvaluationRun {
  const ordered = [...signals].sort((a, b) =>
    a.symbol === b.symbol ? a.ts - b.ts : a.symbol.localeCompare(b.symbol),
  );
  const skipped: Record<string, number> = {};
  const skip = (reason: string): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  const evaluations: SignalEvaluation[] = [];
  for (const signal of ordered) {
    const tape = options.loader.window(
      signal.symbol,
      signal.ts - 120_000,
      signal.ts + options.lookaheadMs + 600_000,
    );
    if (!tape) {
      skip('NO_TAPE');
      continue;
    }
    const entry = options.entryFn
      ? options.entryFn(tape, signal)
      : takerEntry(tape, signal, options.config);
    if (!entry) {
      skip('NO_ENTRY');
      continue;
    }
    const profile = options.horizonsMs
      ? pathProfile(tape, signal.side, entry, options.horizonsMs)
      : undefined;
    if (options.horizonsMs && !profile) {
      skip('TAPE_TOO_SHORT');
      continue;
    }
    const trades: TradeResult[] = [];
    let complete = true;
    for (const policy of options.policies) {
      const trade = simulateExit(tape, signal, entry, policy, options.config);
      if (!trade) {
        complete = false;
        break;
      }
      trades.push(trade);
    }
    if (!complete) {
      skip('EXIT_TAPE_TOO_SHORT');
      continue;
    }
    evaluations.push({ signal, entry, profile, trades });
  }
  return { evaluations, skipped };
}

// ---------------------------------------------------------------------------
// CLI helpers

export function parseDuration(text: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(text.trim());
  if (!match) throw new Error(`bad duration: ${text}`);
  const value = Number(match[1]);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2] as 'ms' | 's' | 'm' | 'h'];
  return value * unit;
}

export function parseList<T>(text: string | undefined, fallback: T[], map: (s: string) => T): T[] {
  if (!text) return fallback;
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(map);
}

export function costModelFromArgs(argv: readonly string[]): CostModel {
  return {
    takerFeeBps: Number(optionValue(argv, '--taker-bps') ?? DEFAULT_COST_MODEL.takerFeeBps),
    makerFeeBps: Number(optionValue(argv, '--maker-bps') ?? DEFAULT_COST_MODEL.makerFeeBps),
    extraSlippageBps: Number(
      optionValue(argv, '--slippage-bps') ?? DEFAULT_COST_MODEL.extraSlippageBps,
    ),
  };
}

export const COMMON_OPTIONS_HELP = `
Common options:
  --signals <file[,file]>   signal JSONL files (research:data:signals); required
  --episode-gap <dur>       collapse same symbol/side signals closer than this (default 10m; 0 = off)
  --cache-dir <dir>         public-data cache (default research/data/cache/binance-public)
  --out-dir <dir>           where to write <name>.md and CSVs (default research/data/cache/reports)
  --taker-bps <n>           taker fee per side (default 5)
  --maker-bps <n>           maker fee per side (default 2)
  --slippage-bps <n>        extra slippage per taker side beyond the aggressor price (default 1)
  --seed <n>                bootstrap / randomization seed (default 1)
  --bootstrap <n>           bootstrap iterations (default 2000)
  --help                    show this help
`;

export interface CommonOptions {
  readonly signals: Signal[];
  readonly rawCount: number;
  readonly signalFiles: string[];
  readonly episodeGapMs: number;
  readonly cacheDir: string;
  readonly outDir: string;
  readonly costs: CostModel;
  readonly seed: number;
  readonly iterations: number;
}

export function commonOptions(argv: readonly string[]): CommonOptions {
  const files = parseList(optionValue(argv, '--signals'), [], (s) => s);
  if (files.length === 0) throw new Error('--signals is required');
  const raw = files.flatMap((file) => readSignals(file));
  const gap = optionValue(argv, '--episode-gap');
  const episodeGapMs = gap === undefined ? 600_000 : gap === '0' ? 0 : parseDuration(gap);
  return {
    signals: episodeGapMs > 0 ? toEpisodes(raw, episodeGapMs) : raw,
    rawCount: raw.length,
    signalFiles: files,
    episodeGapMs,
    cacheDir: optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR,
    outDir: optionValue(argv, '--out-dir') ?? join(__dirname, '..', 'data', 'cache', 'reports'),
    costs: costModelFromArgs(argv),
    seed: Number(optionValue(argv, '--seed') ?? '1'),
    iterations: Number(optionValue(argv, '--bootstrap') ?? '2000'),
  };
}

export function blocked<T>(
  rows: readonly T[],
  ts: (row: T) => number,
  value: (row: T) => number,
): BlockedValue[] {
  return rows.map((row) => ({ block: utcDay(ts(row)), value: value(row) }));
}

export function fmt(value: number, digits = 2): string {
  if (Number.isNaN(value)) return 'n/a';
  if (!Number.isFinite(value)) return value > 0 ? '∞' : '−∞';
  return value.toFixed(digits);
}

export function fmtCi(summary: ReturnSummary, digits = 2): string {
  return `${fmt(summary.mean, digits)} [${fmt(summary.ci.low, digits)}, ${fmt(summary.ci.high, digits)}]`;
}

export function summarize(values: readonly BlockedValue[], options: CommonOptions): ReturnSummary {
  return summarizeReturns(values, { seed: options.seed, iterations: options.iterations });
}

export function mdTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

export function toCsv(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  const headers = Object.keys(rows[0]);
  const escape = (value: unknown): string => {
    const text = value === undefined || value === null ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return (
    [headers.join(','), ...rows.map((row) => headers.map((h) => escape(row[h])).join(','))].join(
      '\n',
    ) + '\n'
  );
}

export function writeOutputs(outDir: string, files: Record<string, string>): void {
  mkdirSync(outDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(outDir, name), content);
}

export function runHeader(title: string, options: CommonOptions, extra: string[] = []): string {
  return [
    `# ${title}`,
    '',
    `- Signals: ${options.signalFiles.join(', ')} — ${options.rawCount} raw, ${options.signals.length} after episode collapse (gap ${options.episodeGapMs / 60_000} min)`,
    `- Costs: taker ${options.costs.takerFeeBps} bps/side, maker ${options.costs.makerFeeBps} bps/side, extra taker slippage ${options.costs.extraSlippageBps} bps/side, spread from aggressor-side fills, funding from fundingRate archives`,
    `- Bootstrap: ${options.iterations} iterations, blocks = UTC days, seed ${options.seed}`,
    ...extra.map((line) => `- ${line}`),
    '',
  ].join('\n');
}
