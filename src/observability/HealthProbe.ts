/**
 * Collects a HealthInputs snapshot: runtime progress and market-data freshness from
 * the runtime diagnostics, the server-clock offset, and for each storage location
 * whether it is writable and how much space its filesystem has left.
 *
 * Read-only: it never creates, writes or deletes files. Filesystem calls are
 * injectable so tests run against a fake filesystem.
 */
import { constants as fsConstants, promises as fsPromises } from 'node:fs';
import path from 'node:path';
import {
  healthFromDiagnostics,
  type ClockHealthInput,
  type HealthInputs,
  type StorageHealth,
} from './HealthChecks';

export interface StatFsResult {
  readonly bavail: number | bigint;
  readonly bsize: number | bigint;
  readonly blocks: number | bigint;
}

export interface HealthProbeFs {
  /** Rejects when `path` is not writable by this process (fs.promises.access with W_OK). */
  access(path: string, mode: number): Promise<void>;
  statfs(path: string): Promise<StatFsResult>;
}

export const nodeHealthProbeFs: HealthProbeFs = {
  access: (path, mode) => fsPromises.access(path, mode),
  statfs: (path) => fsPromises.statfs(path),
};

export interface HealthProbeDeps {
  /** Configured universe (`universe.symbols`). */
  readonly symbols: readonly string[];
  /** BotRuntime.getMarketDataDiagnostics(). */
  readonly diagnostics: () => Record<string, unknown>;
  /** Effective micro-burst mode is not `off` (default true). */
  readonly microBurstActive?: boolean;
  /** Server-clock health; undefined when the exchange has no clock. */
  readonly clock?: () => ClockHealthInput | undefined;
  readonly storage: readonly { readonly label: string; readonly path: string }[];
  readonly fs?: HealthProbeFs;
  readonly now?: () => number;
}

export class HealthProbe {
  private readonly fs: HealthProbeFs;
  private readonly now: () => number;

  constructor(private readonly deps: HealthProbeDeps) {
    this.fs = deps.fs ?? nodeHealthProbeFs;
    this.now = deps.now ?? Date.now;
  }

  async collect(): Promise<HealthInputs> {
    const nowMs = this.now();
    let fromDiagnostics: Pick<HealthInputs, 'runtime' | 'marketData' | 'portfolios'>;
    try {
      fromDiagnostics = healthFromDiagnostics(this.deps.diagnostics(), this.deps.symbols);
    } catch (error) {
      fromDiagnostics = {
        runtime: { status: `DIAGNOSTICS_FAILED:${String(error)}`, startedAtMs: 0 },
        marketData: { initialized: false, symbols: [] },
      };
    }
    let clock: ClockHealthInput | undefined;
    try {
      clock = this.deps.clock?.();
    } catch {
      clock = undefined;
    }
    const storage = await Promise.all(this.deps.storage.map((entry) => this.probeStorage(entry)));
    return {
      nowMs,
      ...fromDiagnostics,
      microBurstActive: this.deps.microBurstActive ?? true,
      ...(clock ? { clock } : {}),
      storage,
    };
  }

  private async probeStorage(entry: { label: string; path: string }): Promise<StorageHealth> {
    let writable = true;
    let error: string | undefined;
    try {
      await this.fs.access(entry.path, fsConstants.W_OK);
    } catch (cause) {
      writable = false;
      error = (cause as NodeJS.ErrnoException).code ?? String(cause);
    }
    let freeBytes: number | undefined;
    let totalBytes: number | undefined;
    try {
      const stats = await this.fs.statfs(entry.path);
      const blockSize = Number(stats.bsize);
      freeBytes = Number(stats.bavail) * blockSize;
      totalBytes = Number(stats.blocks) * blockSize;
    } catch {
      // Unknown space is not reported as low space; writability already covers a missing path.
    }
    return {
      label: entry.label,
      path: entry.path,
      writable,
      ...(error ? { error } : {}),
      ...(freeBytes !== undefined ? { freeBytes, totalBytes } : {}),
    };
  }
}

export interface DirectoryWalkFs {
  readdir(
    directory: string,
    options: { withFileTypes: true },
  ): Promise<{ name: string; isDirectory(): boolean; isFile(): boolean }[]>;
  lstat(file: string): Promise<{ size: number }>;
}

const nodeDirectoryWalkFs: DirectoryWalkFs = {
  readdir: (directory, options) => fsPromises.readdir(directory, options),
  lstat: (file) => fsPromises.lstat(file),
};

/**
 * Total size in bytes of the regular files under `root` (symlinks are not followed).
 * A missing root counts as 0; entries that vanish mid-walk are skipped.
 */
export async function directorySizeBytes(
  root: string,
  io: DirectoryWalkFs = nodeDirectoryWalkFs,
): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    let entries: Awaited<ReturnType<DirectoryWalkFs['readdir']>>;
    try {
      entries = await io.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile())
        total += await io.lstat(full).then(
          (stats) => stats.size,
          () => 0,
        );
    }
  }
  return total;
}
