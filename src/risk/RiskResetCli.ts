/**
 * `npm run risk:reset -- --reason "why"`  clears a latched consecutive-loss halt.
 * `npm run risk:reset -- --status`        shows the ledger state without changing it.
 *
 * Options:
 *   --config <path>   YAML config (selects testnet/mainnet). Default config/bot.yaml.
 *   --db <path>       Explicit ledger file (otherwise derived from the API key in .env,
 *                     or the single ledger file found for the environment).
 *   --actor <name>    Who performs the reset (default: OS user). Recorded in the ledger.
 *   --env-file <path> Secrets file (default .env).
 *
 * Safe to run while the bot is running: the ledger is SQLite (WAL) and the bot reads
 * the halt state from disk on every entry decision.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import { loadConfig, readFlag, resolveConfigPath } from '../config/loadConfig';
import { credentialsFor, loadSecrets } from '../config/secrets';
import { runtimePaths } from '../config/paths';
import {
  MicroBurstNetLossLedger,
  type MicroBurstNetLossSnapshot,
} from '../persistence/MicroBurstNetLossLedger';
import {
  microNetLossLedgerDirectory,
  microNetLossLedgerPath,
} from '../bootstrap/MicroNetLossComposition';

export interface RiskResetOptions {
  databasePath: string;
  reason?: string;
  actor: string;
  statusOnly: boolean;
}

export interface RiskResetOutcome {
  databasePath: string;
  action: 'STATUS' | 'RESET' | 'NOT_HALTED';
  before: MicroBurstNetLossSnapshot;
  after: MicroBurstNetLossSnapshot;
}

/** Locates the ledger file for the configured environment. */
export function locateLedger(input: {
  explicitPath?: string;
  apiKey: string;
  environment: 'testnet' | 'mainnet';
  /** Absolute `runtime.data_dir`. */
  dataDir: string;
}): string {
  if (input.explicitPath) return path.resolve(input.explicitPath);
  const isTestnet = input.environment === 'testnet';
  if (input.apiKey)
    return microNetLossLedgerPath(input.apiKey, isTestnet, input.dataDir).databasePath;
  const directory = microNetLossLedgerDirectory(input.dataDir);
  const suffix = `-${isTestnet ? 'testnet' : 'production'}.sqlite`;
  const candidates = fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((file) => file.endsWith(suffix))
    : [];
  if (candidates.length === 1) return path.join(directory, candidates[0]);
  throw new Error(
    candidates.length === 0
      ? `No ${input.environment} ledger found in ${directory}`
      : `Several ${input.environment} ledgers in ${directory}; pass --db <file>`,
  );
}

/** Opens the ledger with scope taken from its own metadata (no API key needed). */
function openLedger(databasePath: string): MicroBurstNetLossLedger {
  if (!fs.existsSync(databasePath)) throw new Error(`Ledger file not found: ${databasePath}`);
  const raw = new Database(databasePath, { readonly: true, fileMustExist: true });
  let account: string;
  let environment: string;
  let lastSeen = 0;
  try {
    const meta = raw.prepare('SELECT identity FROM micro_loss_meta WHERE id = 1').get() as
      | { identity: string }
      | undefined;
    if (!meta) throw new Error('Ledger has no metadata row');
    const identity = JSON.parse(meta.identity) as unknown[];
    account = String(identity[1]);
    environment = String(identity[2]);
    const calendar = raw.prepare('SELECT last_seen FROM micro_loss_calendar WHERE id = 1').get() as
      | { last_seen: number }
      | undefined;
    lastSeen = calendar?.last_seen ?? 0;
  } finally {
    raw.close();
  }
  // The bot stamps the ledger with exchange time; never move that clock backwards.
  return new MicroBurstNetLossLedger({
    databasePath,
    account,
    environment,
    now: () => Math.max(Date.now(), lastSeen),
  });
}

export function runRiskReset(options: RiskResetOptions): RiskResetOutcome {
  const ledger = openLedger(options.databasePath);
  try {
    const before = ledger.snapshot();
    if (options.statusOnly)
      return { databasePath: options.databasePath, action: 'STATUS', before, after: before };
    if (!options.reason?.trim()) throw new Error('A reason is required: --reason "<why>"');
    const result = ledger.resetLossHalt({ reason: options.reason, actor: options.actor });
    return {
      databasePath: options.databasePath,
      action: result.cleared ? 'RESET' : 'NOT_HALTED',
      before: result.before,
      after: result.after,
    };
  } finally {
    ledger.close();
  }
}

function describe(snapshot: MicroBurstNetLossSnapshot): string {
  return [
    `halted=${snapshot.halted}`,
    `consecutiveLosses=${snapshot.consecutiveLosses}`,
    `pendingSettlements=${snapshot.pendingSettlements}`,
    `blockedReason=${snapshot.blockedReason ?? 'none'}`,
  ].join(' ');
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  try {
    const { config } = loadConfig({ path: resolveConfigPath(argv) });
    const envFile = readFlag(argv, '--env-file');
    const secrets = loadSecrets(envFile ? { envFile } : {});
    const databasePath = locateLedger({
      explicitPath: readFlag(argv, '--db'),
      apiKey: credentialsFor(secrets, config.bot.environment).apiKey,
      environment: config.bot.environment,
      dataDir: runtimePaths(config).dataDir,
    });
    const outcome = runRiskReset({
      databasePath,
      reason: readFlag(argv, '--reason'),
      actor: readFlag(argv, '--actor') ?? `cli:${os.userInfo().username}`,
      statusOnly: argv.includes('--status'),
    });
    console.log(`ledger: ${outcome.databasePath}`);
    console.log(`before: ${describe(outcome.before)}`);
    if (outcome.action === 'RESET')
      console.log(`after:  ${describe(outcome.after)}\nHalt cleared.`);
    if (outcome.action === 'NOT_HALTED') console.log('Nothing to reset: the ledger is not halted.');
  } catch (error) {
    console.error(`risk:reset failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
