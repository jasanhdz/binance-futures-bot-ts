import { constants } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { directorySizeBytes, HealthProbe, type DirectoryWalkFs } from './HealthProbe';

describe('HealthProbe', () => {
  it('collects diagnostics, clock and storage from injected sources (fake fs)', async () => {
    const access = vi.fn(async (path: string, mode: number) => {
      expect(mode).toBe(constants.W_OK);
      if (path === '/ro') throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    const statfs = vi.fn(async (path: string) => {
      if (path === '/ro') throw new Error('statfs unsupported');
      return { bavail: 2_048n, bsize: 4_096, blocks: 10_240n };
    });
    const probe = new HealthProbe({
      symbols: ['BTCUSDT'],
      diagnostics: () => ({
        status: 'READY',
        runtimeProgress: { status: 'RUNNING', startedAtMs: 1 },
        symbols: [
          {
            symbol: 'BTCUSDT',
            orderBook: { lastUpdateAgeMs: 50 },
            streams: { orderBook: { status: 'open' }, aggTrades: { status: 'open' } },
          },
        ],
      }),
      clock: () => ({ offsetMs: 5, syncs: 1, lastSyncAtMs: 99 }),
      storage: [
        { label: 'journals', path: '/data/runtime' },
        { label: 'logs', path: '/ro' },
      ],
      fs: { access, statfs },
      now: () => 1_000,
    });

    const inputs = await probe.collect();

    expect(inputs.nowMs).toBe(1_000);
    expect(inputs.runtime.status).toBe('RUNNING');
    expect(inputs.marketData.symbols).toEqual([
      { symbol: 'BTCUSDT', subscribed: true, streamsOpen: true, dataAgeMs: 50 },
    ]);
    expect(inputs.clock).toEqual({ offsetMs: 5, syncs: 1, lastSyncAtMs: 99 });
    expect(inputs.storage).toEqual([
      {
        label: 'journals',
        path: '/data/runtime',
        writable: true,
        freeBytes: 2_048 * 4_096,
        totalBytes: 10_240 * 4_096,
      },
      { label: 'logs', path: '/ro', writable: false, error: 'EACCES' },
    ]);
  });

  it('reports a diagnostics failure as an unknown runtime instead of throwing', async () => {
    const probe = new HealthProbe({
      symbols: ['BTCUSDT'],
      diagnostics: () => {
        throw new Error('boom');
      },
      clock: () => {
        throw new Error('no clock');
      },
      storage: [],
      fs: {
        access: async () => undefined,
        statfs: async () => ({ bavail: 0, bsize: 0, blocks: 0 }),
      },
      now: () => 5,
    });
    const inputs = await probe.collect();
    expect(inputs.runtime.status).toBe('DIAGNOSTICS_FAILED:Error: boom');
    expect(inputs.marketData).toEqual({ initialized: false, symbols: [] });
    expect(inputs.clock).toBeUndefined();
  });
});

describe('directorySizeBytes', () => {
  it('sums regular files recursively and ignores a missing root (fake fs)', async () => {
    const tree: Record<string, { name: string; dir: boolean }[]> = {
      '/root': [
        { name: 'a.jsonl', dir: false },
        { name: 'sub', dir: true },
        { name: 'link', dir: false },
      ],
      '/root/sub': [{ name: 'b.gz', dir: false }],
    };
    const sizes: Record<string, number> = { '/root/a.jsonl': 100, '/root/sub/b.gz': 250 };
    const io: DirectoryWalkFs = {
      readdir: async (directory) => {
        const entries = tree[directory];
        if (!entries) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return entries.map((entry) => ({
          name: entry.name,
          isDirectory: () => entry.dir,
          // `link` is a symlink: neither a file nor a directory for the walk.
          isFile: () => !entry.dir && entry.name !== 'link',
        }));
      },
      lstat: async (file) => {
        if (!(file in sizes)) throw new Error('vanished');
        return { size: sizes[file] };
      },
    };
    expect(await directorySizeBytes('/root', io)).toBe(350);
    expect(await directorySizeBytes('/nowhere', io)).toBe(0);
  });
});
