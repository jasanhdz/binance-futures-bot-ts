/**
 * `npm run risk:reset -- --reason "why"`  clears a latched consecutive-loss halt and every
 *                                         per-symbol block left by a protective-stop failure.
 * `npm run risk:reset -- --status`        shows the ledger state (halt + active symbol
 *                                         blocks) without changing it.
 * `npm run risk:reset -- --trend --reason "why"`  clears the trend-ensemble LIVE kill-switch
 *                                         latch (`<data_dir>/trend-ensemble/live/halt.json`);
 *                                         with `--status` it only shows it. The book resumes
 *                                         at its next cycle with the peak re-based to the
 *                                         current equity.
 *
 * Options:
 *   --config <path>   YAML config (selects testnet/mainnet). Default config/testnet.yaml.
 *   --db <path>       Explicit ledger file (otherwise derived from the API key in .env,
 *                     or the single ledger file found for the environment).
 *   --actor <name>    Who performs the reset (default: OS user). Recorded in the ledger.
 *   --env-file <path> Secrets file (default .env).
 *
 * Safe to run while the bot is running: the ledger is SQLite (WAL) and the bot reads
 * the halt state and the symbol blocks from disk on every entry decision.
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
import type { SymbolEntryBlock } from './SymbolEntryBlocks';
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

export interface RiskResetOptions {
  databasePath: string;
  reason?: string;
  actor: string;
  statusOnly: boolean;
  /** Wall clock used to decide which symbol blocks are still active. */
  now?: () => number;
}

export interface RiskResetOutcome {
  databasePath: string;
  /** RESET: the halt and/or at least one symbol block was cleared. */
  action: 'STATUS' | 'RESET' | 'NOT_HALTED';
  before: MicroBurstNetLossSnapshot;
  after: MicroBurstNetLossSnapshot;
  /** Symbol blocks active before the command ran. */
  symbolBlocks: SymbolEntryBlock[];
  /** Symbols unblocked by this reset. */
  clearedSymbols: string[];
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
  const nowMs = (options.now ?? Date.now)();
  try {
    const before = ledger.snapshot();
    const symbolBlocks = ledger.activeSymbolBlocks(nowMs);
    if (options.statusOnly)
      return {
        databasePath: options.databasePath,
        action: 'STATUS',
        before,
        after: before,
        symbolBlocks,
        clearedSymbols: [],
      };
    if (!options.reason?.trim()) throw new Error('A reason is required: --reason "<why>"');
    const result = ledger.resetLossHalt({ reason: options.reason, actor: options.actor });
    const clearedSymbols = ledger.clearSymbolBlocks({
      reason: options.reason,
      actor: options.actor,
      nowMs,
    });
    return {
      databasePath: options.databasePath,
      action: result.cleared || clearedSymbols.length > 0 ? 'RESET' : 'NOT_HALTED',
      before: result.before,
      after: result.after,
      symbolBlocks,
      clearedSymbols,
    };
  } finally {
    ledger.close();
  }
}

function describeBlocks(blocks: SymbolEntryBlock[]): string {
  if (!blocks.length) return 'none';
  return blocks
    .map(
      (block) =>
        `${block.symbol} until ${new Date(block.blockedUntilMs).toISOString()} (${block.reason})`,
    )
    .join(', ');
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
    if (argv.includes('--trend')) {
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
    } else {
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
      console.log(`symbol blocks: ${describeBlocks(outcome.symbolBlocks)}`);
      if (outcome.action === 'RESET') {
        console.log(`after:  ${describe(outcome.after)}`);
        if (outcome.before.halted && !outcome.after.halted) console.log('Halt cleared.');
        if (outcome.clearedSymbols.length)
          console.log(`Symbols unblocked: ${outcome.clearedSymbols.join(', ')}`);
      }
      if (outcome.action === 'NOT_HALTED')
        console.log('Nothing to reset: the ledger is not halted and no symbol is blocked.');
    }
  } catch (error) {
    console.error(`risk:reset failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
