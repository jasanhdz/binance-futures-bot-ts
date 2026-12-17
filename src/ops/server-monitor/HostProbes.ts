/**
 * Read-only access to the host used by the server monitor. Everything the checks need
 * goes through this port so tests inject fake /proc files, statfs results, pm2 output
 * and HTTP answers. The real implementation never writes and never needs root.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

export interface FsStats {
  /** Device id, to merge paths that live on the same filesystem. */
  readonly dev: number;
  readonly totalBytes: number;
  /** Bytes available to an unprivileged user (df "Avail"). */
  readonly availBytes: number;
  readonly totalInodes: number;
  readonly freeInodes: number;
}

export interface ExecResult {
  /** Exit code; null when the command could not run or was killed. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export type HttpResult =
  | { readonly status: number; readonly body: string }
  | { readonly error: string };

export interface HostProbes {
  now(): number;
  cpuCount(): number;
  /** File text (the last `tailBytes` bytes when given), or null when it cannot be read. */
  readText(file: string, tailBytes?: number): Promise<string | null>;
  listDir(dir: string): Promise<string[] | null>;
  statfs(target: string): Promise<FsStats>;
  exec(command: string, args: readonly string[], timeoutMs: number): Promise<ExecResult>;
  httpGet(url: string, timeoutMs: number): Promise<HttpResult>;
}

export class NodeHostProbes implements HostProbes {
  now(): number {
    return Date.now();
  }

  cpuCount(): number {
    return os.availableParallelism();
  }

  async readText(file: string, tailBytes?: number): Promise<string | null> {
    try {
      if (tailBytes === undefined) return await fs.promises.readFile(file, 'utf8');
      const handle = await fs.promises.open(file, 'r');
      try {
        const { size } = await handle.stat();
        const length = Math.min(size, tailBytes);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, size - length);
        return buffer.toString('utf8');
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }

  async listDir(dir: string): Promise<string[] | null> {
    try {
      return await fs.promises.readdir(dir);
    } catch {
      return null;
    }
  }

  async statfs(target: string): Promise<FsStats> {
    const [stats, stat] = await Promise.all([fs.promises.statfs(target), fs.promises.stat(target)]);
    return {
      dev: stat.dev,
      totalBytes: stats.blocks * stats.bsize,
      availBytes: stats.bavail * stats.bsize,
      totalInodes: stats.files,
      freeInodes: stats.ffree,
    };
  }

  exec(command: string, args: readonly string[], timeoutMs: number): Promise<ExecResult> {
    return new Promise((resolve) => {
      execFile(
        command,
        [...args],
        { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (!error) return resolve({ code: 0, stdout, stderr });
          const code = typeof error.code === 'number' ? error.code : null;
          resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '', error: error.message });
        },
      );
    });
  }

  async httpGet(url: string, timeoutMs: number): Promise<HttpResult> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      return { status: response.status, body: await response.text() };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}
