/**
 * Layout v1 -> v2: neutral, descriptive names for the persisted state and the trade
 * history. This is the only place that knows the legacy (Aegis-era) names.
 *
 * | v1 (legacy)                                          | v2                                              |
 * | ---------------------------------------------------- | ----------------------------------------------- |
 * | data/state_PROD_AEGIS_STATE_JSON.json                | data/state/global.json                          |
 * | data/state_PROD_AEGIS_STATE_JSON_<SYMBOL>.json       | data/state/symbols/<SYMBOL>.json                |
 * | logs/aegis/turbo_signals_<DATE>.jsonl                | logs/trade-history/signals-<DATE>.jsonl         |
 * | logs/aegis/turbo_trades_<DATE>.jsonl                 | logs/trade-history/trades-<DATE>.jsonl          |
 * | logs/aegis/turbo_trade_events_<DATE>.jsonl           | logs/trade-history/trade-events-<DATE>.jsonl    |
 * | logs/aegis/account_snapshots_<DATE>.jsonl            | logs/trade-history/account-snapshots-<DATE>.jsonl |
 *
 * Archived into `legacy-backup/<id>/` (never read by this version): other `state_PROD*`
 * files (`state_PROD.json`, `state_PROD_PHANTOM_STATE_JSON.json`, `.tmp`, `.bak-*`),
 * `phantom_*.json` and `runtime/aegis_consecutive_loss_state.json*`.
 *
 * File contents are never rewritten. The legacy identifiers inside state and history
 * rows (`positionOwner: 'AEGIS'`, `AEGIS_TURBO` / `MOMENTUM_RIDE` strategy ids,
 * `AEGIS-TURBO-` / `MOMENTUM-RIDE-` trade ids, `MICRO_BURST_V1` counters) are evidence
 * that ownership resolution, the net-loss ledger and the exchange's client order ids
 * depend on; they keep being read as legacy values (see StrategyPositionOwnership.ts,
 * TradeOwnership.ts, FsStateStore.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { exists, sameContent } from './durableFs';
import type {
  LayoutAction,
  LayoutMigration,
  LayoutMigrationPlan,
  LayoutRoot,
  LayoutRoots,
} from './types';

const LEGACY_GLOBAL_STATE = 'state_PROD_AEGIS_STATE_JSON.json';
const LEGACY_SYMBOL_STATE = /^state_PROD_AEGIS_STATE_JSON_([A-Z0-9_]+)\.json$/;
/** Any other file of the legacy `prod` state scope (retired keys, temp files, manual backups). */
const LEGACY_STATE_LEFTOVER = /^state_PROD(_[A-Za-z0-9_]*)?\.json(\..+)?$/;
const LEGACY_PHANTOM_DATA = /^phantom_[A-Za-z0-9_.-]*\.json$/;
const LEGACY_LOSS_STATE = /^aegis_consecutive_loss_state\.json(\..+)?$/;
const LEGACY_HISTORY_DIR = 'aegis';
const LEGACY_HISTORY_FILES: Array<[RegExp, string]> = [
  [/^turbo_signals_(\d{4}-\d{2}-\d{2})\.jsonl$/, 'signals'],
  [/^turbo_trades_(\d{4}-\d{2}-\d{2})\.jsonl$/, 'trades'],
  [/^turbo_trade_events_(\d{4}-\d{2}-\d{2})\.jsonl$/, 'trade-events'],
  [/^account_snapshots_(\d{4}-\d{2}-\d{2})\.jsonl$/, 'account-snapshots'],
];
const RETIRED = 'retired legacy file, not read by this version';

function listFiles(directory: string): string[] {
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

/** Legacy state files in `dataDir` (names only), for read-only tooling that must warn about them. */
export function legacyDataStateFiles(dataDir: string): string[] {
  return listFiles(dataDir).filter(
    (name) => LEGACY_STATE_LEFTOVER.test(name) || LEGACY_PHANTOM_DATA.test(name),
  );
}

export const neutralNamesMigration: LayoutMigration = {
  version: 2,
  name: 'neutral-names',
  plan(roots: LayoutRoots): LayoutMigrationPlan {
    const moves: Array<{ root: LayoutRoot; from: string; to: string }> = [];
    const archives: LayoutAction[] = [];
    const tail: LayoutAction[] = [];
    const unrecognized: LayoutMigrationPlan['unrecognized'] = [];

    for (const name of listFiles(roots.dataDir)) {
      const symbol = LEGACY_SYMBOL_STATE.exec(name);
      if (name === LEGACY_GLOBAL_STATE)
        moves.push({ root: 'data', from: name, to: path.join('state', 'global.json') });
      else if (symbol)
        moves.push({
          root: 'data',
          from: name,
          to: path.join('state', 'symbols', `${symbol[1]}.json`),
        });
      else if (LEGACY_STATE_LEFTOVER.test(name) || LEGACY_PHANTOM_DATA.test(name))
        archives.push({ kind: 'archive', root: 'data', from: name, reason: RETIRED });
    }
    for (const name of listFiles(path.join(roots.dataDir, 'runtime'))) {
      if (LEGACY_LOSS_STATE.test(name))
        archives.push({
          kind: 'archive',
          root: 'data',
          from: path.join('runtime', name),
          reason: RETIRED,
        });
    }

    const historyDir = path.join(roots.logsDir, LEGACY_HISTORY_DIR);
    let historyMoves = 0;
    for (const name of listFiles(historyDir)) {
      const match = LEGACY_HISTORY_FILES.map(
        ([pattern, prefix]) => [pattern.exec(name), prefix] as const,
      ).find(([found]) => found);
      if (match?.[0]) {
        historyMoves += 1;
        moves.push({
          root: 'logs',
          from: path.join(LEGACY_HISTORY_DIR, name),
          to: path.join('trade-history', `${match[1]}-${match[0][1]}.jsonl`),
        });
      } else unrecognized.push({ root: 'logs', path: path.join(LEGACY_HISTORY_DIR, name) });
    }
    // The legacy directory goes away only when everything in it is migrated here.
    if (exists(historyDir) && fs.readdirSync(historyDir).length === historyMoves)
      tail.push({ kind: 'remove-empty-dir', root: 'logs', dir: LEGACY_HISTORY_DIR });

    const actions: LayoutAction[] = [];
    const conflicts: LayoutMigrationPlan['conflicts'] = [];
    const rootDir = (root: LayoutRoot) => (root === 'data' ? roots.dataDir : roots.logsDir);
    for (const move of moves) {
      const target = path.join(rootDir(move.root), move.to);
      if (!exists(target)) actions.push({ kind: 'move', ...move });
      else if (sameContent(path.join(rootDir(move.root), move.from), target))
        actions.push({
          kind: 'archive',
          root: move.root,
          from: move.from,
          reason: `identical copy already at ${move.to}`,
        });
      else conflicts.push(move);
    }
    return { actions: [...actions, ...archives, ...tail], conflicts, unrecognized };
  },
};
