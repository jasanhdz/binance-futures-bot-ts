/**
 * Generic research signal: any strategy (recorded or simulated) reduces to this shape,
 * so the breakeven / baseline / maker / horizon tooling is strategy-agnostic.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { type Side } from '../lib/costs';

export interface Signal {
  /** Stable identifier (unique within a file). */
  readonly id: string;
  /** Where it came from, e.g. `shadow-signals`, `blackbox`, `approx-v1`, `RANDOM_SIDE`. */
  readonly source: string;
  readonly symbol: string;
  /** Decision time (epoch ms): the earliest moment the signal could have acted. */
  readonly ts: number;
  readonly side: Side;
  /** Reference price at decision time (informational; fills come from the tape). */
  readonly entryRef?: number;
  /** Absolute structural stop / target prices, when the strategy defines them. */
  readonly stopPrice?: number;
  readonly targetPrice?: number;
  /** Stop / target distances in bps from the entry fill (used when prices are absent). */
  readonly stopBps?: number;
  readonly targetBps?: number;
  /** Price of the level the signal reacts to (support for LONG, resistance for SHORT). */
  readonly levelPrice?: number;
  /** Free-form tags (strategy version, setup, etc.). */
  readonly tags?: Readonly<Record<string, string>>;
}

export function readSignals(path: string): Signal[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Signal);
}

export function writeSignals(path: string, signals: readonly Signal[]): void {
  writeFileSync(path, signals.map((signal) => JSON.stringify(signal)).join('\n') + '\n');
}

/**
 * Collapses correlated signals into independent episodes: a signal on the same symbol
 * and side within `gapMs` of the previous one (chained) belongs to the same episode and
 * only the first is kept. docs/RESEARCH.md: never count every tick as a sample.
 */
export function toEpisodes(signals: readonly Signal[], gapMs: number): Signal[] {
  const sorted = [...signals].sort((a, b) => a.ts - b.ts);
  const lastSeen = new Map<string, number>();
  const episodes: Signal[] = [];
  for (const signal of sorted) {
    const key = `${signal.symbol}/${signal.side}`;
    const previous = lastSeen.get(key);
    lastSeen.set(key, signal.ts);
    if (previous !== undefined && signal.ts - previous <= gapMs) continue;
    episodes.push(signal);
  }
  return episodes;
}

/** Drops exact duplicates (same symbol, side and timestamp), keeping the first. */
export function dedupeSignals(signals: readonly Signal[]): Signal[] {
  const seen = new Set<string>();
  const out: Signal[] = [];
  for (const signal of signals) {
    const key = `${signal.symbol}/${signal.side}/${Math.round(signal.ts / 1000)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(signal);
  }
  return out;
}
