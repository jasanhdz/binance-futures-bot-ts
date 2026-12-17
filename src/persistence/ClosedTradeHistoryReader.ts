import { promises as fs } from 'fs';
import path from 'path';
import type { ClosedTradeOutcome } from '../risk/ConsecutiveLossTracker';
import { isVerifiedBotMetricRecord } from './TradeOwnership';
import { tradeHistoryDir } from './TradeHistoryLogger';
import { TRADE_HISTORY_TRADES_FILE } from './StateLayout';
import { isMicroBurstStrategy } from '../strategies/MicroBurstLegacy';

type CachedFile<T> = { ino: number; mtimeMs: number; size: number; outcomes: T[] };

const strategyCache = new Map<string, Map<string, CachedFile<ClosedTradeOutcome>>>();

async function readCachedOutcomeFiles<T>(
  baseDir: string,
  cacheKey: string,
  accept: (record: Record<string, unknown>) => T | undefined,
  cache: Map<string, Map<string, CachedFile<T>>>,
): Promise<T[]> {
  let files: string[];
  try {
    files = (await fs.readdir(baseDir))
      .filter((file) => TRADE_HISTORY_TRADES_FILE.test(file))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const previous = cache.get(cacheKey) ?? new Map<string, CachedFile<T>>();
  const current = new Map<string, CachedFile<T>>();
  for (const file of files) {
    const filePath = path.join(baseDir, file);
    const stat = await fs.stat(filePath);
    const cached = previous.get(file);
    if (
      cached &&
      cached.ino === stat.ino &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      current.set(file, cached);
      continue;
    }
    const outcomes: T[] = [];
    const content = await fs.readFile(filePath, 'utf8');
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        const outcome = accept(JSON.parse(line) as Record<string, unknown>);
        if (outcome !== undefined) outcomes.push(outcome);
      } catch {
        // Ignore incomplete or malformed journal lines.
      }
    }
    current.set(file, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, outcomes });
  }
  cache.set(cacheKey, current);
  return files.flatMap((file) => current.get(file)?.outcomes ?? []);
}

function parseStrategyOutcome(
  record: Record<string, unknown>,
  mode: string,
): ClosedTradeOutcome | undefined {
  if (record.status !== 'CLOSED' || !isMicroBurstStrategy(record.strategy) || record.mode !== mode)
    return undefined;
  if (!isVerifiedBotMetricRecord(record)) return undefined;
  const metadata = record.metadata;
  if (
    metadata &&
    typeof metadata === 'object' &&
    (metadata as Record<string, unknown>).pnl_status === 'ESTIMATED_FROM_MARK_PRICE'
  )
    return undefined;
  if (typeof record.trade_id !== 'string' || typeof record.closed_at !== 'string') return undefined;
  if (typeof record.pnl_usdt !== 'number' || !Number.isFinite(record.pnl_usdt)) return undefined;
  if (!Number.isFinite(Date.parse(record.closed_at))) return undefined;
  return { tradeId: record.trade_id, closedAt: record.closed_at, pnlUsdt: record.pnl_usdt };
}

export async function readStrategyClosedTradeOutcomes(
  baseDir = tradeHistoryDir(),
  mode: string,
): Promise<ClosedTradeOutcome[]> {
  return readCachedOutcomeFiles(
    baseDir,
    `${baseDir}|${mode}`,
    (record) => parseStrategyOutcome(record, mode),
    strategyCache,
  );
}
