import { readdir, stat, unlink } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';

/**
 * Disk budget for the rotating observational JSONL sinks (decision black box, market
 * snapshots, strategy telemetry). Only ROTATED files (`<name>.<iso-timestamp>.<seq><ext>` and
 * their `.gz`) are candidates; the active files are never deleted. Deletion order:
 * 1. rotated files older than `retentionDays`;
 * 2. oldest rotated files while the total size (active files included) exceeds `maxTotalBytes`.
 * Observational and fail-open: errors are logged and never propagate to trading.
 */
export interface JsonlRetentionSweeperOptions {
  /** Active file paths of every managed sink (each defines one rotated-file family). */
  activeFiles: readonly string[];
  retentionDays: number;
  maxTotalBytes: number;
  now?: () => number;
  /** Files modified more recently than this are skipped (rotation/compression in progress). */
  minAgeMs?: number;
  logger?: {
    info(message: string, context?: Record<string, unknown>): void;
    warn(message: string, context?: Record<string, unknown>): void;
  };
}

export interface JsonlRetentionSweepResult {
  deleted: { path: string; bytes: number; reason: 'AGE' | 'BUDGET' }[];
  totalBytesBefore: number;
  totalBytesAfter: number;
}

interface Candidate {
  path: string;
  bytes: number;
  mtimeMs: number;
}

const DEFAULT_MIN_AGE_MS = 120_000;

export class JsonlRetentionSweeper {
  private timer?: NodeJS.Timeout;
  private running?: Promise<JsonlRetentionSweepResult>;
  private readonly families: { dir: string; pattern: RegExp; active: string }[];

  constructor(private readonly options: JsonlRetentionSweeperOptions) {
    if (!(options.retentionDays > 0) || !(options.maxTotalBytes > 0))
      throw new Error('JSONL_RETENTION_INVALID_LIMITS');
    this.families = options.activeFiles.map((file) => {
      const active = resolve(file);
      const parsed = parse(active);
      return {
        dir: dirname(active),
        active,
        pattern: new RegExp(
          `^${escapeRegExp(parsed.name)}\\.\\d{4}-\\d{2}-\\d{2}T[0-9-]+Z\\.\\d+${escapeRegExp(parsed.ext)}(\\.gz)?$`,
        ),
      };
    });
  }

  /** Runs one sweep now (startup) and then every `intervalMs` (unref'd timer). */
  start(intervalMs: number): void {
    void this.sweep();
    if (intervalMs > 0) {
      this.timer = setInterval(() => void this.sweep(), intervalMs);
      this.timer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** Never overlaps itself; a concurrent call joins the sweep in progress. */
  sweep(): Promise<JsonlRetentionSweepResult> {
    this.running ??= this.sweepOnce()
      .catch((error) => {
        this.options.logger?.warn('blackbox_retention_sweep_failed', { error: String(error) });
        return { deleted: [], totalBytesBefore: 0, totalBytesAfter: 0 };
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async sweepOnce(): Promise<JsonlRetentionSweepResult> {
    const now = (this.options.now ?? Date.now)();
    const minAgeMs = this.options.minAgeMs ?? DEFAULT_MIN_AGE_MS;
    const activeSet = new Set(this.families.map((family) => family.active));
    let activeBytes = 0;
    for (const active of activeSet) activeBytes += await sizeOf(active);

    const rotated: Candidate[] = [];
    const seen = new Set<string>();
    for (const family of this.families) {
      let names: string[];
      try {
        names = await readdir(family.dir);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      for (const name of names) {
        const path = join(family.dir, name);
        if (activeSet.has(path) || seen.has(path) || !family.pattern.test(name)) continue;
        seen.add(path);
        try {
          const metadata = await stat(path);
          if (metadata.isFile())
            rotated.push({ path, bytes: metadata.size, mtimeMs: metadata.mtimeMs });
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
    }

    const totalBytesBefore = activeBytes + rotated.reduce((sum, file) => sum + file.bytes, 0);
    let total = totalBytesBefore;
    const deleted: JsonlRetentionSweepResult['deleted'] = [];
    const remove = async (file: Candidate, reason: 'AGE' | 'BUDGET') => {
      try {
        await unlink(file.path);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      total -= file.bytes;
      deleted.push({ path: file.path, bytes: file.bytes, reason });
    };

    const cutoff = now - this.options.retentionDays * 86_400_000;
    rotated.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
    const kept: Candidate[] = [];
    for (const file of rotated) {
      if (file.mtimeMs < cutoff) await remove(file, 'AGE');
      else kept.push(file);
    }
    for (const file of kept) {
      if (total <= this.options.maxTotalBytes) break;
      if (now - file.mtimeMs < minAgeMs) continue;
      await remove(file, 'BUDGET');
    }

    if (deleted.length)
      this.options.logger?.info('blackbox_retention_deleted', {
        files: deleted.map((file) => ({ path: file.path, bytes: file.bytes, reason: file.reason })),
        deletedBytes: deleted.reduce((sum, file) => sum + file.bytes, 0),
        totalBytesBefore,
        totalBytesAfter: total,
        retentionDays: this.options.retentionDays,
        maxTotalBytes: this.options.maxTotalBytes,
      });
    if (total > this.options.maxTotalBytes)
      this.options.logger?.warn('blackbox_retention_budget_exceeded', {
        totalBytes: total,
        maxTotalBytes: this.options.maxTotalBytes,
        reason: 'ACTIVE_FILES_OR_RECENT_ROTATIONS',
      });
    return { deleted, totalBytesBefore, totalBytesAfter: total };
  }
}

async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (isMissing(error)) return 0;
    throw error;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}
