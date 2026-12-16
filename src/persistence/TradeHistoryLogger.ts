import {
  type StrategyAccountSnapshotInput,
  StrategyHistoryLogger,
  type StrategyProvenanceFields as GenericStrategyProvenanceFields,
  type StrategySignalHistoryInput,
  type StrategyTradeCloseInput,
  type StrategyTradeEventInput,
  type StrategyTradeOpenInput,
  type StrategyTradeOwnershipFields,
  type StrategyVotes,
  sanitizeJsonValue,
} from '../observability/StrategyHistoryLogger';
import { type LegacyStrategyId, type StrategyId } from '../strategies/StrategyIdentity';
import { type Logger } from '../observability/Logger';
import path from 'path';
import { defaultRuntimePaths } from '../config/paths';

export type HistoryVotes = StrategyVotes;
export type HistoryStrategy = StrategyId | LegacyStrategyId;
export type StrategyProvenanceFields = GenericStrategyProvenanceFields;
export type TradeOwnershipFields = StrategyTradeOwnershipFields;
export type SignalHistoryInput = StrategySignalHistoryInput;
export type TradeOpenInput = StrategyTradeOpenInput;
export type TradeCloseInput = StrategyTradeCloseInput;
export type TradeEventInput = StrategyTradeEventInput;
export type AccountSnapshotInput = StrategyAccountSnapshotInput;

/**
 * Historical on-disk location and file prefixes of the trade history journal.
 * Kept unchanged so restarts keep reading the existing persisted history.
 */
export const TRADE_HISTORY_SUBDIR = 'aegis';

/** `<logging.dir>/aegis`. */
export function tradeHistoryDir(logsDir: string = defaultRuntimePaths().logsDir): string {
  return path.join(logsDir, TRADE_HISTORY_SUBDIR);
}

export function generateSignalId(symbol: string, timestamp: Date = new Date()): string {
  return `SIGNAL-${safeToken(symbol)}-${formatIdTimestamp(timestamp)}`;
}

export { sanitizeJsonValue };

export function generateStrategyTradeId(
  strategy: HistoryStrategy,
  symbol: string,
  timestamp: Date = new Date(),
): string {
  const prefix = strategy === 'MICRO_BURST' ? 'MICRO-BURST' : strategy.replace(/_/g, '-');
  return `${prefix}-${safeToken(symbol)}-${formatIdTimestamp(timestamp)}`;
}

export function getPortfolioSessionId(timestamp: Date = new Date()): string {
  return `SESSION-${formatDate(timestamp).replace(/-/g, '')}`;
}

export class TradeHistoryLogger extends StrategyHistoryLogger {
  constructor(options: { baseDir?: string; logger?: Logger } = {}) {
    super({
      ...options,
      baseDir: options.baseDir ?? tradeHistoryDir(),
      filePrefixes: {
        signals: 'turbo_signals',
        trades: 'turbo_trades',
        trade_events: 'turbo_trade_events',
        account_snapshots: 'account_snapshots',
      },
      writeFailureMessage: 'trade_history_write_failed',
    });
  }
}

function safeToken(value: string): string {
  return String(value || 'UNKNOWN')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function formatIdTimestamp(timestamp: Date): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return [
    timestamp.getUTCFullYear(),
    pad(timestamp.getUTCMonth() + 1),
    pad(timestamp.getUTCDate()),
    '-',
    pad(timestamp.getUTCHours()),
    pad(timestamp.getUTCMinutes()),
    pad(timestamp.getUTCSeconds()),
    '-',
    pad(timestamp.getUTCMilliseconds(), 3),
  ].join('');
}

function formatDate(timestamp: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${timestamp.getUTCFullYear()}-${pad(timestamp.getUTCMonth() + 1)}-${pad(timestamp.getUTCDate())}`;
}
