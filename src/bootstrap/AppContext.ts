import type { BuildInfo } from '../config/buildInfo';
import type { LoadedConfig } from '../config/loadConfig';
import type { BotConfig } from '../config/schema';
import type { Secrets } from '../config/secrets';
import type { RuntimePaths } from '../config/paths';

/** Everything decided at startup, passed explicitly from `main.ts` to every composition step. */
export interface AppContext {
  readonly config: BotConfig;
  /** Absolute path + hash of the YAML file that produced `config`. */
  readonly loaded: LoadedConfig;
  readonly secrets: Secrets;
  readonly build: BuildInfo;
  /** Absolute data/log roots from `runtime.data_dir` and `logging.dir`. */
  readonly paths: RuntimePaths;
}
