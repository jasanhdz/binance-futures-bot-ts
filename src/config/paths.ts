/**
 * Filesystem locations of everything the runtime writes. Both roots come from
 * the YAML config (`runtime.data_dir`, `logging.dir`); relative values resolve
 * against the working directory. Runtime modules receive these absolute paths
 * from the composition root and never build `data/` or `logs/` paths themselves.
 */
import path from 'node:path';
import { RuntimeSchema, LoggingSchema } from './schema';

export interface RuntimePaths {
  /** Durable runtime data: portfolio state, the trend live journal, caches. */
  readonly dataDir: string;
  /** Logs and human-readable journals. */
  readonly logsDir: string;
}

export function runtimePaths(
  config: { runtime: { data_dir: string }; logging: { dir: string } },
  cwd: string = process.cwd(),
): RuntimePaths {
  return Object.freeze({
    dataDir: path.resolve(cwd, config.runtime.data_dir),
    logsDir: path.resolve(cwd, config.logging.dir),
  });
}

/** Schema defaults resolved against the working directory (tests and standalone tooling). */
export function defaultRuntimePaths(cwd: string = process.cwd()): RuntimePaths {
  return runtimePaths({ runtime: RuntimeSchema.parse({}), logging: LoggingSchema.parse({}) }, cwd);
}
