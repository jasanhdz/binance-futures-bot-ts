/**
 * `npm run risk:reset -- --trend --status`         shows the trend-ensemble LIVE kill-switch
 *                                                  latch (`<data_dir>/trend-ensemble/live/halt.json`).
 * `npm run risk:reset -- --trend --reason "why"`   clears it. The book resumes at its next
 *                                                  cycle with the peak re-based to the
 *                                                  current equity.
 *
 * `--trend` is the only reset left (the micro-burst net-loss ledger was retired with the
 * strategy, docs/decisions/0009-archive-micro-burst.md); it stays required so a command
 * written for the old ledger never clears the trend latch by accident.
 *
 * Options:
 *   --config <path>   YAML config (selects runtime.data_dir). Default config/testnet.yaml.
 *   --actor <name>    Who performs the reset (default: OS user). Recorded in halt.json.
 */
import os from 'node:os';
import { loadConfig, readFlag, resolveConfigPath } from '../config/loadConfig';
import { runtimePaths } from '../config/paths';
import { trendEnsembleDir } from '../bootstrap/TrendEnsembleComposition';
import {
  TrendLiveStore,
  trendLiveDir,
  type TrendHalt,
} from '../strategies/trend-ensemble/application/TrendLiveStore';

export interface TrendRiskResetOutcome {
  haltFile: string;
  action: 'STATUS' | 'RESET' | 'NOT_HALTED';
  before: TrendHalt;
  after: TrendHalt;
}

/** Clears (or shows) the trend-ensemble live kill-switch latch. */
export function runTrendRiskReset(options: {
  dataDir: string;
  reason?: string;
  actor: string;
  statusOnly: boolean;
  now?: () => number;
}): TrendRiskResetOutcome {
  const store = new TrendLiveStore(trendLiveDir(trendEnsembleDir(options.dataDir)));
  const before = store.loadHalt();
  if (options.statusOnly || !before.halted)
    return {
      haltFile: store.haltFile,
      action: options.statusOnly ? 'STATUS' : 'NOT_HALTED',
      before,
      after: before,
    };
  if (!options.reason?.trim()) throw new Error('A reason is required: --reason "<why>"');
  const after: TrendHalt = {
    halted: false,
    reason: before.reason,
    atMs: before.atMs,
    detail: before.detail,
    resetAtMs: (options.now ?? Date.now)(),
    resetReason: options.reason,
    resetActor: options.actor,
  };
  store.saveHalt(after);
  return { haltFile: store.haltFile, action: 'RESET', before, after };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  try {
    if (!argv.includes('--trend'))
      throw new Error(
        'only the trend-ensemble live latch can be reset: npm run risk:reset -- --trend ' +
          '(--status | --reason "<why>")',
      );
    const { config } = loadConfig({ path: resolveConfigPath(argv) });
    const outcome = runTrendRiskReset({
      dataDir: runtimePaths(config).dataDir,
      reason: readFlag(argv, '--reason'),
      actor: readFlag(argv, '--actor') ?? `cli:${os.userInfo().username}`,
      statusOnly: argv.includes('--status'),
    });
    console.log(`trend halt: ${outcome.haltFile}`);
    console.log(`before: ${JSON.stringify(outcome.before)}`);
    if (outcome.action === 'RESET') console.log('Trend kill switch cleared.');
    if (outcome.action === 'NOT_HALTED')
      console.log('Nothing to reset: the trend book is not halted.');
  } catch (error) {
    console.error(`risk:reset failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
