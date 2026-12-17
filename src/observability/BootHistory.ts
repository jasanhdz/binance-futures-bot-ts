/**
 * Boot counter persisted in `runtime.data_dir` (`boot-history.json`).
 *
 * pm2/Docker restart counts are not visible from inside the process, so every
 * start appends its timestamp here; the AlertMonitor raises RESTART_LOOP when more
 * than `alerts.restart_max_boots` boots fall inside `alerts.restart_window_ms`.
 * Only timestamps newer than the retention window are kept, so the file stays tiny.
 * Failures never block startup: they are logged and the boot is counted in memory.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from './Logger';

export const BOOT_HISTORY_FILE = 'boot-history.json';

export interface BootHistoryFs {
  readFileSync(file: string, encoding: 'utf8'): string;
  writeFileSync(file: string, data: string, options: { mode: number }): void;
  renameSync(from: string, to: string): void;
  mkdirSync(directory: string, options: { recursive: true }): unknown;
}

export class BootHistory {
  private boots: number[] = [];

  constructor(
    private readonly filePath: string,
    private readonly logger: Pick<Logger, 'warn'>,
    private readonly io: BootHistoryFs = fs,
  ) {}

  static inDataDir(dataDir: string, logger: Pick<Logger, 'warn'>, io?: BootHistoryFs) {
    return new BootHistory(path.join(dataDir, BOOT_HISTORY_FILE), logger, io);
  }

  /** Appends this boot, drops entries older than `retainMs` and persists the result. */
  record(nowMs: number, retainMs: number): readonly number[] {
    const previous = this.read().filter((at) => at > nowMs - retainMs && at <= nowMs);
    this.boots = [...previous, nowMs].sort((a, b) => a - b);
    try {
      this.io.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.tmp`;
      this.io.writeFileSync(temporary, `${JSON.stringify({ boots: this.boots })}\n`, {
        mode: 0o600,
      });
      this.io.renameSync(temporary, this.filePath);
    } catch (error) {
      this.logger.warn('boot_history_write_failed', {
        path: this.filePath,
        error: String(error),
      });
    }
    return this.boots;
  }

  /** Boots recorded within the last `windowMs` (this one included). */
  bootsWithin(nowMs: number, windowMs: number): number {
    return this.boots.filter((at) => at > nowMs - windowMs).length;
  }

  private read(): number[] {
    let raw: string;
    try {
      raw = this.io.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.logger.warn('boot_history_read_failed', { path: this.filePath, error: String(error) });
      return [];
    }
    try {
      const parsed = JSON.parse(raw) as { boots?: unknown };
      return Array.isArray(parsed.boots)
        ? parsed.boots.filter((at): at is number => typeof at === 'number' && Number.isFinite(at))
        : [];
    } catch (error) {
      this.logger.warn('boot_history_unreadable', { path: this.filePath, error: String(error) });
      return [];
    }
  }
}
