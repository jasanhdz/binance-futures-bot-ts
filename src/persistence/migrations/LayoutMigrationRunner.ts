/**
 * Versioned migration runner for the persisted layout under `runtime.data_dir` and
 * `logging.dir`. Runs at startup before any state store, journal or history reader is
 * opened, and from `npm run ops:migrate-state` (dry run by default).
 *
 * Files in `<data_dir>`:
 * - `.layout-version`        current layout version (missing = 1, the legacy layout).
 * - `.layout-migration.json` in-progress marker (migration id); present only while a
 *                            migration runs or after a crash, so a resume reuses the id.
 * - `.layout-migration.lock` exclusive lock (pid + host); a dead pid on this host is
 *                            taken over.
 * - `migrations.log`         append-only, fsynced log of every step.
 * - `legacy-backup/<id>/`    original files that were archived or copied across devices.
 *
 * Safety: the plan is computed under the lock and refused if any old and new name both
 * exist with different bytes. Moves are a same-filesystem rename (atomic); across
 * devices the file is copied to `<new>.migrating`, fsynced and renamed, and the original
 * is then moved into `legacy-backup/<id>/`. Every step is idempotent, so re-running after
 * a crash at any point completes the migration. Nothing is ever deleted except the
 * runner's own lock and marker files and an emptied legacy directory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CURRENT_LAYOUT_VERSION } from '../StateLayout';
import {
  appendLineDurable,
  copyFileDurable,
  ensureDirDurable,
  exists,
  fsyncDir,
  sameContent,
  writeFileAtomic,
} from './durableFs';
import type {
  LayoutAction,
  LayoutConflict,
  LayoutMigration,
  LayoutMigrationPlan,
  LayoutRoot,
  LayoutRoots,
} from './types';
import { neutralNamesMigration } from './v2NeutralNames';
import { retireMicroBurstMigration } from './v3RetireMicroBurst';

export const LAYOUT_VERSION_FILE = '.layout-version';
export const LAYOUT_PROGRESS_FILE = '.layout-migration.json';
export const LAYOUT_LOCK_FILE = '.layout-migration.lock';
export const MIGRATIONS_LOG_FILE = 'migrations.log';
export const LEGACY_BACKUP_DIR = 'legacy-backup';

/** Every migration, in version order. The last one's version is CURRENT_LAYOUT_VERSION. */
export const LAYOUT_MIGRATIONS: readonly LayoutMigration[] = [
  neutralNamesMigration,
  retireMicroBurstMigration,
];

export interface PlannedMigration extends LayoutMigrationPlan {
  version: number;
  name: string;
}

export interface LayoutPlan {
  currentVersion: number;
  targetVersion: number;
  migrations: PlannedMigration[];
  conflicts: LayoutConflict[];
  /** True when applying would change anything (actions or the version marker). */
  pending: boolean;
}

export interface ApplyOptions {
  now?: () => Date;
  logger?: { info(message: string, context?: unknown): void };
  /** Test seam: called before every mutating step; throwing simulates a crash there. */
  beforeStep?: (step: string) => void;
  /** Test seam for the same-filesystem rename of a move (to simulate EXDEV). */
  rename?: (from: string, to: string) => void;
  migrations?: readonly LayoutMigration[];
}

export interface ApplyResult {
  changed: boolean;
  migrationId: string | null;
  plan: LayoutPlan;
}

export class LayoutMigrationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'LayoutMigrationError';
  }
}

export function readLayoutVersion(dataDir: string): number {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dataDir, LAYOUT_VERSION_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 1;
    throw error;
  }
  const version = Number(raw.trim());
  if (!Number.isInteger(version) || version < 1)
    throw new LayoutMigrationError(
      'LAYOUT_VERSION_INVALID',
      `${path.join(dataDir, LAYOUT_VERSION_FILE)} contains ${JSON.stringify(raw.trim())}`,
    );
  return version;
}

/** Read-only: what a migration would do now. Never writes. */
export function planLayoutMigration(
  roots: LayoutRoots,
  migrations: readonly LayoutMigration[] = LAYOUT_MIGRATIONS,
): LayoutPlan {
  const currentVersion = readLayoutVersion(roots.dataDir);
  const targetVersion = migrations.at(-1)?.version ?? CURRENT_LAYOUT_VERSION;
  if (currentVersion > targetVersion)
    throw new LayoutMigrationError(
      'LAYOUT_VERSION_UNSUPPORTED',
      `data_dir layout is version ${currentVersion}, this build understands up to ` +
        `${targetVersion}; run a newer build or restore a matching backup`,
    );
  // Every migration is idempotent, so all of them are re-planned: legacy files that
  // reappear after a migration (e.g. a restored backup) are detected, not ignored.
  const planned = migrations.map((migration) => ({
    version: migration.version,
    name: migration.name,
    ...migration.plan(roots),
  }));
  const conflicts = planned.flatMap((migration) => migration.conflicts);
  return {
    currentVersion,
    targetVersion,
    migrations: planned,
    conflicts,
    pending:
      currentVersion < targetVersion ||
      planned.some((migration) => migration.actions.length > 0) ||
      // An interrupted run still has to clear its marker.
      exists(path.join(roots.dataDir, LAYOUT_PROGRESS_FILE)),
  };
}

function conflictError(conflicts: LayoutConflict[], roots: LayoutRoots): LayoutMigrationError {
  const list = conflicts
    .map((c) => `${display(roots, c.root, c.from)} vs ${display(roots, c.root, c.to)}`)
    .join('; ');
  return new LayoutMigrationError(
    'LAYOUT_MIGRATION_CONFLICT',
    `old and new file both exist with different content: ${list}. Nothing was changed. ` +
      'Decide which copy is current, move the other one out of the data/logs directories ' +
      'and start again (see docs/RUNBOOK.md).',
  );
}

function rootDir(roots: LayoutRoots, root: LayoutRoot): string {
  return root === 'data' ? roots.dataDir : roots.logsDir;
}

function display(roots: LayoutRoots, root: LayoutRoot, relative: string): string {
  return `<${root === 'data' ? 'data_dir' : 'logs_dir'}>/${relative}`.replace(/\\/g, '/');
}

function migrationIdFrom(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function acquireLock(dataDir: string): () => void {
  const lockPath = path.join(dataDir, LAYOUT_LOCK_FILE);
  const content = JSON.stringify({ pid: process.pid, host: os.hostname() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, content, { flag: 'wx', mode: 0o600 });
      fsyncDir(dataDir);
      return () => fs.rmSync(lockPath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let holder: { pid?: unknown; host?: unknown } = {};
    try {
      holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as typeof holder;
    } catch {
      // Unreadable lock: treated as foreign below.
    }
    const stale =
      holder.host === os.hostname() &&
      typeof holder.pid === 'number' &&
      holder.pid !== process.pid &&
      !pidAlive(holder.pid);
    if (!stale)
      throw new LayoutMigrationError(
        'LAYOUT_MIGRATION_LOCKED',
        `${lockPath} is held by ${JSON.stringify(holder)}; another bot or migration is ` +
          'using this data_dir. If you are sure none is, remove the lock file and retry.',
      );
    fs.rmSync(lockPath, { force: true });
  }
  throw new LayoutMigrationError('LAYOUT_MIGRATION_LOCKED', `could not acquire ${lockPath}`);
}

/**
 * Applies every pending migration. Idempotent; safe to re-run after a crash at any step.
 * Throws LayoutMigrationError (nothing changed) on conflicts.
 */
export function applyLayoutMigration(roots: LayoutRoots, options: ApplyOptions = {}): ApplyResult {
  const migrations = options.migrations ?? LAYOUT_MIGRATIONS;
  const step = options.beforeStep ?? (() => undefined);
  const rename = options.rename ?? fs.renameSync;
  const now = options.now ?? (() => new Date());

  const initial = planLayoutMigration(roots, migrations);
  if (initial.conflicts.length) throw conflictError(initial.conflicts, roots);
  if (!initial.pending) return { changed: false, migrationId: null, plan: initial };

  ensureDirDurable(roots.dataDir);
  const release = acquireLock(roots.dataDir);
  try {
    // Re-plan under the lock: the filesystem may have changed since the first look.
    const plan = planLayoutMigration(roots, migrations);
    if (plan.conflicts.length) throw conflictError(plan.conflicts, roots);
    if (!plan.pending) return { changed: false, migrationId: null, plan };

    const progressPath = path.join(roots.dataDir, LAYOUT_PROGRESS_FILE);
    let migrationId: string;
    if (exists(progressPath)) {
      migrationId = String(
        (JSON.parse(fs.readFileSync(progressPath, 'utf8')) as { id?: unknown }).id ?? '',
      );
      if (!/^[0-9TZ-]+$/.test(migrationId))
        throw new LayoutMigrationError('LAYOUT_PROGRESS_INVALID', `${progressPath} is unreadable`);
    } else {
      migrationId = migrationIdFrom(now());
      step('write progress marker');
      writeFileAtomic(
        progressPath,
        `${JSON.stringify({ id: migrationId, from: plan.currentVersion, to: plan.targetVersion })}\n`,
      );
    }
    const logPath = path.join(roots.dataDir, MIGRATIONS_LOG_FILE);
    const log = (message: string) => {
      appendLineDurable(logPath, `${now().toISOString()} ${migrationId} ${message}`);
      options.logger?.info('state_layout_migration', { migrationId, step: message });
    };
    log(`start: layout v${plan.currentVersion} -> v${plan.targetVersion}`);

    const backup = (root: LayoutRoot, relative: string) => {
      const source = path.join(rootDir(roots, root), relative);
      if (!exists(source)) return;
      const base = path.join(rootDir(roots, root), LEGACY_BACKUP_DIR, migrationId, relative);
      let target = base;
      for (let n = 1; exists(target); n += 1) target = `${base}.${n}`;
      ensureDirDurable(path.dirname(target));
      step(`backup ${relative}`);
      fs.renameSync(source, target);
      fsyncDir(path.dirname(source));
      fsyncDir(path.dirname(target));
      log(
        `archived ${display(roots, root, relative)} -> ${display(roots, root, path.relative(rootDir(roots, root), target))}`,
      );
    };

    const perform = (action: LayoutAction) => {
      const base = rootDir(roots, action.root);
      if (action.kind === 'archive') return backup(action.root, action.from);
      if (action.kind === 'remove-empty-dir') {
        const directory = path.join(base, action.dir);
        if (!exists(directory) || fs.readdirSync(directory).length > 0) return;
        step(`remove empty ${action.dir}`);
        fs.rmdirSync(directory);
        fsyncDir(path.dirname(directory));
        log(`removed empty directory ${display(roots, action.root, action.dir)}`);
        return;
      }
      const source = path.join(base, action.from);
      const target = path.join(base, action.to);
      if (!exists(source)) return; // already moved by an earlier (interrupted) run
      if (exists(target)) {
        // Crash after a cross-device copy, before the original went to the backup.
        if (!sameContent(source, target))
          throw conflictError([{ root: action.root, from: action.from, to: action.to }], roots);
        return backup(action.root, action.from);
      }
      ensureDirDurable(path.dirname(target));
      step(`move ${action.from}`);
      try {
        rename(source, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        step(`copy ${action.from}`);
        copyFileDurable(source, target);
        log(
          `copied ${display(roots, action.root, action.from)} -> ${display(roots, action.root, action.to)} (cross-device)`,
        );
        return backup(action.root, action.from);
      }
      fsyncDir(path.dirname(source));
      fsyncDir(path.dirname(target));
      log(
        `moved ${display(roots, action.root, action.from)} -> ${display(roots, action.root, action.to)}`,
      );
    };

    for (const [index, migration] of plan.migrations.entries()) {
      // A later migration is re-planned once the earlier ones ran: v1 -> v3 in one start
      // must archive what v2 just moved into place.
      const current = index === 0 ? migration : migrations[index].plan(roots);
      if (current.conflicts.length) throw conflictError(current.conflicts, roots);
      for (const action of current.actions) perform(action);
      if (migration.version > readLayoutVersion(roots.dataDir)) {
        step(`write version ${migration.version}`);
        writeFileAtomic(path.join(roots.dataDir, LAYOUT_VERSION_FILE), `${migration.version}\n`);
        log(`layout version ${migration.version} (${migration.name})`);
      }
    }
    step('remove progress marker');
    fs.rmSync(progressPath, { force: true });
    fsyncDir(roots.dataDir);
    log('done');
    return { changed: true, migrationId, plan };
  } finally {
    release();
  }
}

/** Human-readable plan (dry run output of `ops:migrate-state`). */
export function formatLayoutPlan(plan: LayoutPlan, roots: LayoutRoots): string {
  const lines = [
    `State layout: version ${plan.currentVersion} (target ${plan.targetVersion})`,
    `  data_dir: ${roots.dataDir}`,
    `  logs_dir: ${roots.logsDir}`,
  ];
  for (const migration of plan.migrations) {
    lines.push(
      `Migration v${migration.version} ${migration.name}: ${migration.actions.length} action(s)`,
    );
    for (const action of migration.actions) {
      if (action.kind === 'move')
        lines.push(
          `  move     ${display(roots, action.root, action.from)} -> ${display(roots, action.root, action.to)}`,
        );
      else if (action.kind === 'archive')
        lines.push(
          `  archive  ${display(roots, action.root, action.from)} -> ` +
            `${display(roots, action.root, `${LEGACY_BACKUP_DIR}/<id>/${action.from}`)} (${action.reason})`,
        );
      else lines.push(`  rmdir    ${display(roots, action.root, action.dir)} (once empty)`);
    }
    for (const item of migration.unrecognized)
      lines.push(
        `  keep     ${display(roots, item.root, item.path)} (not recognised, left in place)`,
      );
  }
  if (plan.conflicts.length) {
    lines.push(`CONFLICTS (${plan.conflicts.length}): migration refused, nothing will change`);
    for (const c of plan.conflicts)
      lines.push(
        `  ${display(roots, c.root, c.from)} differs from ${display(roots, c.root, c.to)}`,
      );
  } else lines.push('Conflicts: none');
  if (!plan.pending) lines.push('Nothing to migrate: the layout is current.');
  return lines.join('\n');
}
