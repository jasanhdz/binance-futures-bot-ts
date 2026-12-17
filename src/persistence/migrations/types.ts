/** Shared types of the persisted-layout migrations. */

/** The two configured roots: `runtime.data_dir` and `logging.dir` (absolute). */
export interface LayoutRoots {
  readonly dataDir: string;
  readonly logsDir: string;
}

export type LayoutRoot = 'data' | 'logs';

/** Paths are relative to their root. */
export type LayoutAction =
  | { kind: 'move'; root: LayoutRoot; from: string; to: string }
  | { kind: 'archive'; root: LayoutRoot; from: string; reason: string }
  | { kind: 'remove-empty-dir'; root: LayoutRoot; dir: string };

/** Old and new name both exist with different bytes: the migration refuses to choose. */
export interface LayoutConflict {
  root: LayoutRoot;
  from: string;
  to: string;
}

export interface LayoutMigrationPlan {
  actions: LayoutAction[];
  conflicts: LayoutConflict[];
  /** Files inside a legacy directory that the migration does not recognise (left in place). */
  unrecognized: Array<{ root: LayoutRoot; path: string }>;
}

export interface LayoutMigration {
  /** Layout version this migration produces. */
  readonly version: number;
  readonly name: string;
  /** Read-only: inspects the roots and lists what must change. Must be idempotent. */
  plan(roots: LayoutRoots): LayoutMigrationPlan;
}
