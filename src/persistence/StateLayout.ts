/**
 * On-disk layout of the bot's persisted state (layout version 3).
 *
 * Every path is built from the two configured roots (`runtime.data_dir`, `logging.dir`).
 * The portfolio strategies own their directories under `data_dir` (see
 * `bootstrap/*Composition.ts`). Older layouts are only known to `./migrations/`, which
 * moves or archives them at startup before anything else opens the directories.
 */

/** Layout version written to `<data_dir>/.layout-version` by the migration runner. */
export const CURRENT_LAYOUT_VERSION = 3;
