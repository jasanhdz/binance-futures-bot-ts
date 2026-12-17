/**
 * On-disk layout of the bot's persisted state and trade history (layout version 2).
 *
 * Every path is built from the two configured roots (`runtime.data_dir`,
 * `logging.dir`). Older layouts are only known to `./migrations/`, which moves
 * them here at startup before any store is opened.
 */
import path from 'node:path';

/** Layout version written to `<data_dir>/.layout-version` by the migration runner. */
export const CURRENT_LAYOUT_VERSION = 2;

/** `<data_dir>/state`. */
export function stateDir(dataDir: string): string {
  return path.join(dataDir, 'state');
}

/** Account-wide state (daily risk): `<data_dir>/state/global.json`. */
export function globalStatePath(dataDir: string): string {
  return path.join(stateDir(dataDir), 'global.json');
}

/** Telegram command listener: last acknowledged getUpdates offset. */
export function telegramCommandsStatePath(dataDir: string): string {
  return path.join(stateDir(dataDir), 'telegram-commands.json');
}

/** `<data_dir>/state/symbols`. */
export function symbolStateDir(dataDir: string): string {
  return path.join(stateDir(dataDir), 'symbols');
}

/** File name of a symbol's state: upper-case, anything but `[A-Z0-9]` replaced by `_`. */
export function symbolStateFileName(symbol: string): string {
  return `${symbolStateKey(symbol)}.json`;
}

export function symbolStateKey(symbol: string): string {
  return symbol.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/** Per-symbol state (position ownership, ids, stop, quarantines). */
export function symbolStatePath(dataDir: string, symbol: string): string {
  return path.join(symbolStateDir(dataDir), symbolStateFileName(symbol));
}

/** Trade history journal directory: `<logging.dir>/trade-history`. */
export const TRADE_HISTORY_SUBDIR = 'trade-history';

export function tradeHistoryDirIn(logsDir: string): string {
  return path.join(logsDir, TRADE_HISTORY_SUBDIR);
}

/** `<prefix>-YYYY-MM-DD.jsonl` file prefixes of the trade history journal. */
export const TRADE_HISTORY_PREFIXES = {
  signals: 'signals',
  trades: 'trades',
  trade_events: 'trade-events',
  account_snapshots: 'account-snapshots',
} as const;

/** Daily closed/open trade rows, re-read at startup for cooldown and loss streaks. */
export const TRADE_HISTORY_TRADES_FILE = /^trades-\d{4}-\d{2}-\d{2}\.jsonl$/;
