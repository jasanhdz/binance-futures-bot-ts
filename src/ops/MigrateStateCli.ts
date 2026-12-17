/**
 * `npm run ops:migrate-state -- [--config <yaml>] [--data-dir <dir>] [--logs-dir <dir>] [--apply]`
 *
 * Offline and local: prints the persisted-layout migration plan (dry run) and, with
 * --apply, runs it. The bot runs the same migration automatically at startup.
 * Exit codes: 0 ok, 1 error, 2 conflicts (nothing changed).
 */
import path from 'node:path';
import { loadConfig, readFlag, resolveConfigPath } from '../config/loadConfig';
import { runtimePaths } from '../config/paths';
import {
  applyLayoutMigration,
  formatLayoutPlan,
  LayoutMigrationError,
  planLayoutMigration,
} from '../persistence/migrations/LayoutMigrationRunner';

export const MIGRATE_STATE_HELP = `Usage: npm run ops:migrate-state -- [options]

Shows how the persisted state and trade history under runtime.data_dir and
logging.dir would be renamed to the current layout (dry run, read-only) and,
with --apply, applies it. The bot applies the same migration automatically at
startup; use this to review the plan before deploying. Back up data_dir and
logs_dir first. Never deletes data: retired files go to
<data_dir>/legacy-backup/<id>/; every step is logged in <data_dir>/migrations.log.

Options:
  --config <path>     YAML config (default: $BOT_CONFIG or config/bot.yaml)
  --data-dir <dir>    use this data_dir instead of the config's runtime.data_dir
  --logs-dir <dir>    use this logs dir instead of the config's logging.dir
  --apply             apply the plan (default: dry run)
  --help              show this help

Exit codes: 0 ok, 1 error, 2 conflict (old and new file differ; nothing changed).`;

export function runMigrateState(argv: readonly string[]): { text: string; exitCode: number } {
  const dataFlag = readFlag(argv, '--data-dir');
  const logsFlag = readFlag(argv, '--logs-dir');
  const configured =
    dataFlag && logsFlag
      ? undefined
      : runtimePaths(loadConfig({ path: resolveConfigPath(argv) }).config);
  const roots = {
    dataDir: dataFlag ? path.resolve(dataFlag) : configured!.dataDir,
    logsDir: logsFlag ? path.resolve(logsFlag) : configured!.logsDir,
  };
  const plan = planLayoutMigration(roots);
  const text = formatLayoutPlan(plan, roots);
  if (plan.conflicts.length) return { text, exitCode: 2 };
  if (!argv.includes('--apply'))
    return {
      text: plan.pending
        ? `${text}\nDry run: nothing changed. Re-run with --apply (or start the bot) to migrate.`
        : text,
      exitCode: 0,
    };
  if (!plan.pending) return { text, exitCode: 0 };
  try {
    const result = applyLayoutMigration(roots);
    return {
      text: `${text}\nApplied (migration ${result.migrationId}); see ${path.join(roots.dataDir, 'migrations.log')}.`,
      exitCode: 0,
    };
  } catch (error) {
    if (error instanceof LayoutMigrationError && error.code === 'LAYOUT_MIGRATION_CONFLICT')
      return { text: `${text}\n${error.message}`, exitCode: 2 };
    throw error;
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) console.log(MIGRATE_STATE_HELP);
  else
    try {
      const { text, exitCode } = runMigrateState(argv);
      console.log(text);
      process.exitCode = exitCode;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
}
