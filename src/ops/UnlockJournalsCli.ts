/**
 * `npm run ops:unlock-journals -- [--config <yaml>] [--apply] [--confirm-owner-stopped]`
 *
 * Offline and local: inspects `<runtime.data_dir>/runtime/*.jsonl.lock` and removes
 * only the locks that are safe to remove (see UnlockJournals.ts). Never needs secrets.
 * Exit code 1 when `--apply` leaves a lock in place.
 */
import path from 'node:path';
import { loadConfig, readFlag, resolveConfigPath } from '../config/loadConfig';
import { runtimePaths } from '../config/paths';
import { formatUnlockReport, unlockJournals } from './UnlockJournals';

export const UNLOCK_HELP = `Usage: npm run ops:unlock-journals -- [options]

Lists the durable-journal locks in <runtime.data_dir>/runtime and, with --apply,
removes the ones that are safe to remove. Run it with the bot STOPPED, as the
bot's user, on the host/container that mounts the data volume.

A lock is removed only when no process on this host has the lock or its journal
open (/proc/<pid>/fd), its recorded owner pid is not alive on this host, and its
content did not change meanwhile. A lock written under another hostname (e.g. a
previous Docker container) or in an unknown format also needs
--confirm-owner-stopped: confirm first that no other bot, host or container uses
the same data_dir. Journal files are never modified.

Options:
  --config <path>           YAML config (default: $BOT_CONFIG or config/testnet.yaml)
  --data-dir <dir>          use this data_dir instead of the config's runtime.data_dir
  --apply                   remove the removable locks (default: dry run)
  --confirm-owner-stopped   also remove locks from another host or of unknown format
  --help                    show this help`;

export function runUnlockJournals(argv: readonly string[]): { text: string; failed: boolean } {
  const explicit = readFlag(argv, '--data-dir');
  const dataDir = explicit
    ? path.resolve(explicit)
    : runtimePaths(loadConfig({ path: resolveConfigPath(argv) }).config).dataDir;
  const runtimeDir = path.join(dataDir, 'runtime');
  const apply = argv.includes('--apply');
  const outcomes = unlockJournals(runtimeDir, {
    apply,
    confirmOwnerStopped: argv.includes('--confirm-owner-stopped'),
  });
  return {
    text: formatUnlockReport(runtimeDir, outcomes, apply),
    failed: apply && outcomes.some((outcome) => outcome.action !== 'REMOVED'),
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) console.log(UNLOCK_HELP);
  else
    try {
      const { text, failed } = runUnlockJournals(argv);
      console.log(text);
      if (failed) process.exitCode = 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
}
