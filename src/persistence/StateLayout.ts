/**
 * On-disk layout of the bot's persisted state (layout version 3).
 *
 * Every path is built from the two configured roots (`runtime.data_dir`, `logging.dir`).
 * The portfolio strategies own their directories under `data_dir` (see
 * `bootstrap/*Composition.ts`). Older layouts are only known to `./migrations/`, which
 * moves or archives them at startup before anything else opens the directories.
 */

import path from 'node:path';

/** Layout version written to `<data_dir>/.layout-version` by the migration runner. */
export const CURRENT_LAYOUT_VERSION = 3;

/**
 * Telegram command listener: last acknowledged getUpdates offset,
 * `<data_dir>/telegram-commands.json`. Kept outside the retired `state/` directory, which
 * the v3 migration archives whole.
 */
export function telegramCommandsStatePath(dataDir: string): string {
  return path.join(dataDir, 'telegram-commands.json');
}
