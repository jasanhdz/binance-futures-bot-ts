/**
 * Loaders that turn what the bot recorded into generic research signals.
 *
 * - Shadow signals (`logs/micro-burst/shadow-signals/*.jsonl`): one record per
 *   ENTRY_INTENT with market price, structural stop and destination.
 * - Decision black box (`data/strategy-blackbox/strategy-decisions/*.jsonl[.gz]`): only
 *   micro-burst ENTRY_INTENT records are used (pre-filter the multi-GB archives with
 *   `zcat | grep '"decision":"ENTRY_INTENT"' | grep MICRO_BURST` first; see the report).
 *
 * Records with pre-2023 timestamps are test fixtures ("golden" replays written into the
 * same folder by older test runs) and are discarded.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { type Side } from '../lib/costs';
import { type Signal } from '../edge/signal';

/** 2023-01-01T00:00:00Z: anything earlier is a fixture, not a market observation. */
export const MIN_REAL_TIMESTAMP_MS = 1_672_531_200_000;

function readJsonLines(path: string): unknown[] {
  const raw = readFileSync(path);
  const text = path.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  const records: unknown[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Truncated last line of a live-appended file.
    }
  }
  return records;
}

function listFiles(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir)
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => join(dir, name));
}

const isSide = (value: unknown): value is Side => value === 'LONG' || value === 'SHORT';
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export function shadowSignalFromRecord(record: Record<string, any>): Signal | undefined {
  if (record.decision !== 'ENTRY_INTENT' || !isSide(record.side)) return undefined;
  const ts = num(record.observedAtMs);
  if (ts === undefined || ts < MIN_REAL_TIMESTAMP_MS || typeof record.symbol !== 'string') {
    return undefined;
  }
  const side: Side = record.side;
  return {
    id: String(record.shadowSignalId ?? `${record.symbol}-${side}-${ts}`),
    source: 'shadow-signals',
    symbol: record.symbol,
    ts,
    side,
    entryRef: num(record.marketPrice),
    stopPrice: num(record.structuralStopPrice),
    targetPrice: num(record.destinationPrice),
    levelPrice: num(side === 'LONG' ? record.support : record.resistance),
    tags: {
      strategyVersion: String(record.strategyVersion ?? 'unknown'),
      codeCommitSha: String(record.codeCommitSha ?? 'unknown').slice(0, 12),
    },
  };
}

export function loadShadowSignals(dir: string): Signal[] {
  const signals: Signal[] = [];
  for (const file of listFiles(dir, /\.jsonl(\.gz)?$/)) {
    for (const record of readJsonLines(file)) {
      const signal = shadowSignalFromRecord(record as Record<string, any>);
      if (signal) signals.push(signal);
    }
  }
  return signals;
}

export function blackboxSignalFromRecord(record: Record<string, any>): Signal | undefined {
  if (record.decision !== 'ENTRY_INTENT' || !isSide(record.side)) return undefined;
  const strategyId = String(record.strategy?.strategyId ?? '');
  if (!strategyId.startsWith('MICRO_BURST')) return undefined;
  const ts = num(record.evaluatedAtReceivedMs) ?? num(record.strategyTimestampMs);
  if (ts === undefined || ts < MIN_REAL_TIMESTAMP_MS || typeof record.symbol !== 'string') {
    return undefined;
  }
  return {
    id: String(record.decisionId ?? `${record.symbol}-${record.side}-${ts}`),
    source: 'blackbox',
    symbol: record.symbol,
    ts,
    side: record.side,
    stopPrice: num(record.structuralInvalidation),
    targetPrice: num(record.destinationPrice),
    tags: {
      strategyVersion: String(record.strategy?.strategyVersion ?? 'unknown'),
      mode: String(record.mode ?? 'unknown'),
    },
  };
}

export function loadBlackboxSignals(dir: string): Signal[] {
  const signals: Signal[] = [];
  for (const file of listFiles(dir, /\.jsonl(\.gz)?$/)) {
    for (const record of readJsonLines(file)) {
      const signal = blackboxSignalFromRecord(record as Record<string, any>);
      if (signal) signals.push(signal);
    }
  }
  return signals;
}

/** Merges sources, dropping a later-source signal that repeats an earlier one within `toleranceMs`. */
export function mergeSignalSources(
  sources: readonly (readonly Signal[])[],
  toleranceMs = 15_000,
): Signal[] {
  const merged: Signal[] = [];
  const byKey = new Map<string, number[]>();
  for (const source of sources) {
    for (const signal of source) {
      const key = `${signal.symbol}/${signal.side}`;
      const times = byKey.get(key) ?? [];
      if (times.some((t) => Math.abs(t - signal.ts) <= toleranceMs)) continue;
      times.push(signal.ts);
      byKey.set(key, times);
      merged.push(signal);
    }
  }
  return merged.sort((a, b) => a.ts - b.ts);
}
