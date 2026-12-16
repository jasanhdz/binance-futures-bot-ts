import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeMicroNetLossLedger } from './MicroNetLossComposition';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const work of cleanup.splice(0).reverse()) work();
  vi.restoreAllMocks();
});

describe('Micro critical ledger composition', () => {
  it('does not open storage without an API key (public-data shadow mode)', () => {
    const mkdir = vi.spyOn(fs, 'mkdirSync');
    expect(composeMicroNetLossLedger('', false, os.tmpdir())).toBeUndefined();
    expect(mkdir).not.toHaveBeenCalled();
  });

  it('separates credential/environment scopes and initializes each ledger automatically', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'micro-ledger-composition-'));
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    vi.spyOn(process, 'cwd').mockReturnValue(directory);
    for (const [credential, testnet] of [
      ['synthetic-a', false],
      ['synthetic-b', false],
      ['synthetic-a', true],
    ] as const) {
      const ledger = composeMicroNetLossLedger(
        credential,
        testnet,
        path.join(directory, 'data'),
        async () => 100_000,
      )!;
      await ledger.ready();
      await vi.waitFor(() =>
        expect(ledger.snapshot()).toMatchObject({ initialized: true, blockedReason: null }),
      );
      ledger.close();
    }
    const files = fs.readdirSync(path.join(directory, 'data', 'runtime', 'micro-net-loss'));
    expect(files.filter((file) => file.endsWith('.sqlite'))).toHaveLength(3);
    expect(files.every((file) => !file.includes('synthetic'))).toBe(true);
  });

  it('rejects a symlinked storage directory instead of following it', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'micro-ledger-symlink-'));
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    vi.spyOn(process, 'cwd').mockReturnValue(directory);
    fs.mkdirSync(path.join(directory, 'actual'));
    fs.symlinkSync(path.join(directory, 'actual'), path.join(directory, 'data'));
    expect(() =>
      composeMicroNetLossLedger('synthetic', false, path.join(directory, 'data')),
    ).toThrow('MICRO_NET_LOSS_STORAGE_NOT_OWNED');
  });
});
