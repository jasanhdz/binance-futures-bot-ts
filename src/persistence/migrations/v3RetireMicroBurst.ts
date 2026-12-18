/**
 * Layout v2 -> v3: retire the persisted state of micro-burst
 * (docs/decisions/0009-archive-micro-burst.md). Nothing in this version reads it, so it is
 * archived into `legacy-backup/<id>/` (never deleted, contents never rewritten):
 *
 * | Root | Archived (if present)                                                        |
 * | ---- | ---------------------------------------------------------------------------- |
 * | data | `state/` (global + per-symbol state)                                          |
 * | data | `runtime/{entry,stop,close}-mutations-*` (durable journals, locks, takeovers) |
 * | data | `runtime/micro-net-loss/` (net-loss ledger), `runtime/strategy-loss/`         |
 * | data | `strategy-telemetry/`, `strategy-blackbox/`, `micro-burst/`                   |
 * | logs | `trade-history/`, `micro-burst/`                                              |
 *
 * `runtime/` is removed only once empty; any file there this migration does not know is
 * left in place and listed in the plan. Portfolio state (`trend-ensemble/`, `funding-xs/`,
 * `combo-trend-funding/`), boot history, reports and logs are untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { exists } from './durableFs';
import type { LayoutAction, LayoutMigration, LayoutMigrationPlan, LayoutRoots } from './types';

const REASON = 'micro-burst state, retired by ADR 0009 (not read by this version)';
const DATA_DIRS = ['state', 'strategy-telemetry', 'strategy-blackbox', 'micro-burst'];
const RUNTIME_DIRS = ['micro-net-loss', 'strategy-loss'];
const RUNTIME_JOURNAL = /^(entry|stop|close)-mutations-.+$/;
const LOGS_DIRS = ['trade-history', 'micro-burst'];

function entries(directory: string): fs.Dirent[] {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

export const retireMicroBurstMigration: LayoutMigration = {
  version: 3,
  name: 'retire-micro-burst',
  plan(roots: LayoutRoots): LayoutMigrationPlan {
    const actions: LayoutAction[] = [];
    const unrecognized: LayoutMigrationPlan['unrecognized'] = [];
    for (const dir of DATA_DIRS)
      if (exists(path.join(roots.dataDir, dir)))
        actions.push({ kind: 'archive', root: 'data', from: dir, reason: REASON });

    const runtimeDir = path.join(roots.dataDir, 'runtime');
    const runtimeEntries = entries(runtimeDir).sort((a, b) => a.name.localeCompare(b.name));
    let retired = 0;
    for (const entry of runtimeEntries) {
      const known = entry.isDirectory()
        ? RUNTIME_DIRS.includes(entry.name)
        : RUNTIME_JOURNAL.test(entry.name);
      if (known) {
        retired += 1;
        actions.push({
          kind: 'archive',
          root: 'data',
          from: path.join('runtime', entry.name),
          reason: REASON,
        });
      } else unrecognized.push({ root: 'data', path: path.join('runtime', entry.name) });
    }
    if (exists(runtimeDir) && retired === runtimeEntries.length)
      actions.push({ kind: 'remove-empty-dir', root: 'data', dir: 'runtime' });

    for (const dir of LOGS_DIRS)
      if (exists(path.join(roots.logsDir, dir)))
        actions.push({ kind: 'archive', root: 'logs', from: dir, reason: REASON });
    return { actions, conflicts: [], unrecognized };
  },
};
