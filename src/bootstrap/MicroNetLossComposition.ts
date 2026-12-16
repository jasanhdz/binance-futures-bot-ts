import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MicroBurstNetLossLedger } from '../persistence/MicroBurstNetLossLedger';
import { MicroUtcClock } from '../persistence/MicroUtcClock';

/** Directory holding one ledger file per (API key, environment). */
export function microNetLossLedgerDirectory(dataDir: string): string {
  return path.join(dataDir, 'runtime', 'micro-net-loss');
}

/** Ledger file for an API key; the key itself is only stored as a sha256 digest. */
export function microNetLossLedgerPath(apiKey: string, isTestnet: boolean, dataDir: string) {
  const account = microNetLossAccount(apiKey);
  const environment = isTestnet ? 'testnet' : 'production';
  return {
    account,
    environment,
    databasePath: path.join(
      microNetLossLedgerDirectory(dataDir),
      `micro-net-loss-${account}-${environment}.sqlite`,
    ),
  };
}

export function microNetLossAccount(apiKey: string): string {
  return `binance-key-${createHash('sha256').update(apiKey).digest('hex')}`;
}

/**
 * Opens the durable net-loss ledger for the trading account. Without an API key there
 * is no account to protect (public-data shadow mode) and no ledger is opened; LIVE
 * entries are then refused with MICRO_NET_LOSS_LEDGER_UNAVAILABLE.
 */
export function composeMicroNetLossLedger(
  apiKey: string,
  isTestnet: boolean,
  /** Absolute `runtime.data_dir`. */
  dataDir: string,
  readServerTime?: (signal: AbortSignal) => Promise<number>,
  clock = readServerTime ? new MicroUtcClock(readServerTime) : undefined,
  maxConsecutiveLosses = 3,
): MicroBurstNetLossLedger | undefined {
  if (!apiKey.trim()) return undefined;
  const { account, environment, databasePath } = microNetLossLedgerPath(apiKey, isTestnet, dataDir);
  const data = dataDir;
  const runtime = path.join(data, 'runtime');
  const directory = path.join(runtime, 'micro-net-loss');
  for (const parent of [data, runtime, directory]) {
    try {
      fs.lstatSync(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      fs.mkdirSync(parent, { mode: 0o700 });
    }
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.())
      throw new Error('MICRO_NET_LOSS_STORAGE_NOT_OWNED');
    if (parent === directory && (stat.mode & 0o077) !== 0)
      throw new Error('MICRO_NET_LOSS_STORAGE_NOT_PRIVATE');
    const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.())
      throw new Error('MICRO_NET_LOSS_STORAGE_NOT_OWNED');
  }
  if (!clock) throw new Error('MICRO_NET_LOSS_EXCHANGE_CLOCK_REQUIRED');
  return new MicroBurstNetLossLedger({
    databasePath,
    account,
    environment,
    now: () => clock.now(),
    clockReady: () => clock.ready(),
    maxConsecutiveLosses,
  });
}
