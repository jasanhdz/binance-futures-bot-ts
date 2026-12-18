import { applyLayoutMigration } from '../persistence/migrations/LayoutMigrationRunner';
import type { RuntimePaths } from '../config/paths';
import type { Logger } from '../observability/Logger';

/**
 * Brings `runtime.data_dir` / `logging.dir` to the current persisted layout (automatic,
 * idempotent migration; throws on conflicts so the bot never starts on ambiguous state).
 * Must run before any store, journal or cache touches the directories.
 */
export function migrateStateLayout(paths: RuntimePaths, logger: Logger): void {
  const result = applyLayoutMigration(
    { dataDir: paths.dataDir, logsDir: paths.logsDir },
    { logger },
  );
  if (result.changed)
    logger.warn('state_layout_migrated', {
      migrationId: result.migrationId,
      fromVersion: result.plan.currentVersion,
      toVersion: result.plan.targetVersion,
      actions: result.plan.migrations.reduce((sum, m) => sum + m.actions.length, 0),
    });
}
