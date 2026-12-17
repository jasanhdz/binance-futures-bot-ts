import { FsStateStore } from '../persistence/FsStateStore';
import { applyLayoutMigration } from '../persistence/migrations/LayoutMigrationRunner';
import type { RuntimePaths } from '../config/paths';
import type { Logger } from '../observability/Logger';

/**
 * Brings `runtime.data_dir` / `logging.dir` to the current persisted layout (automatic,
 * idempotent migration; throws on conflicts so the bot never starts on ambiguous state)
 * and only then opens the state store. Must run before any journal, ledger or history
 * reader touches the directories.
 */
export function openStateStore(paths: RuntimePaths, logger: Logger): FsStateStore {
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
  return FsStateStore.forDataDir(paths.dataDir, logger);
}
