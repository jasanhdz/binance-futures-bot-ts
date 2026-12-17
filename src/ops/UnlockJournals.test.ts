import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileBackedExecutionJournal } from '../execution/ExecutionJournal';
import {
  formatUnlockReport,
  inspectJournalLocks,
  procOpenHandleHolders,
  unlockJournals,
  type UnlockJournalsDeps,
} from './UnlockJournals';
import { runUnlockJournals, UNLOCK_HELP } from './UnlockJournalsCli';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function runtimeDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unlock-journals-'));
  dirs.push(root);
  const directory = path.join(root, 'runtime');
  fs.mkdirSync(directory);
  return fs.realpathSync(directory);
}

function lockLine(pid: number, hostname: string): string {
  return `${JSON.stringify({ pid, hostname, instanceId: 'i', processStartedAtMs: 1, token: 't' })}\n`;
}

const deps = (overrides: Partial<UnlockJournalsDeps> = {}): UnlockJournalsDeps => ({
  hostname: 'host-b',
  selfPid: 999_999,
  isProcessAlive: (pid) => pid === 4242,
  openHandleHolders: () => [],
  ...overrides,
});

describe('unlock journals', () => {
  it('classifies every lock and removes nothing in a dry run', () => {
    const dir = runtimeDir();
    fs.writeFileSync(path.join(dir, 'entry-mutations-a-testnet.jsonl'), '');
    fs.writeFileSync(
      path.join(dir, 'entry-mutations-a-testnet.jsonl.lock'),
      lockLine(10, 'host-b'),
    );
    fs.writeFileSync(
      path.join(dir, 'stop-mutations-a-testnet.jsonl.lock'),
      lockLine(4242, 'host-b'),
    );
    fs.writeFileSync(path.join(dir, 'close-mutations-a-testnet.jsonl.lock'), lockLine(1, 'host-a'));
    fs.writeFileSync(path.join(dir, 'other.jsonl.lock'), 'garbage');
    fs.writeFileSync(path.join(dir, 'unrelated.lock'), 'x');

    const verdicts = inspectJournalLocks(dir, deps()).map((inspection) => [
      path.basename(inspection.lockPath),
      inspection.verdict,
    ]);
    expect(verdicts).toEqual([
      ['close-mutations-a-testnet.jsonl.lock', 'UNVERIFIABLE'],
      ['entry-mutations-a-testnet.jsonl.lock', 'STALE'],
      ['other.jsonl.lock', 'UNVERIFIABLE'],
      ['stop-mutations-a-testnet.jsonl.lock', 'OWNER_ALIVE'],
    ]);

    const outcomes = unlockJournals(dir, { apply: false, confirmOwnerStopped: true }, deps());
    expect(outcomes.map((outcome) => outcome.action)).toEqual([
      'WOULD_REMOVE',
      'WOULD_REMOVE',
      'WOULD_REMOVE',
      'KEPT',
    ]);
    expect(fs.readdirSync(dir)).toHaveLength(6);
    expect(formatUnlockReport(dir, outcomes, false)).toContain('dry run');
  });

  it('removes a stale lock (and its orphan takeover guard), but a foreign one only when confirmed', () => {
    const dir = runtimeDir();
    const stale = path.join(dir, 'entry-mutations-a-testnet.jsonl.lock');
    const foreign = path.join(dir, 'close-mutations-a-testnet.jsonl.lock');
    fs.writeFileSync(stale, lockLine(10, 'host-b'));
    fs.writeFileSync(`${stale}.takeover`, '');
    fs.writeFileSync(foreign, lockLine(1, 'old-container'));

    const first = unlockJournals(dir, { apply: true, confirmOwnerStopped: false }, deps());
    expect(first.map((o) => [path.basename(o.inspection.lockPath), o.action])).toEqual([
      ['close-mutations-a-testnet.jsonl.lock', 'KEPT'],
      ['entry-mutations-a-testnet.jsonl.lock', 'REMOVED'],
      ['entry-mutations-a-testnet.jsonl.lock.takeover', 'REMOVED'],
    ]);
    expect(first[0].reason).toContain('--confirm-owner-stopped');
    expect(fs.existsSync(foreign)).toBe(true);

    const second = unlockJournals(dir, { apply: true, confirmOwnerStopped: true }, deps());
    expect(second.map((o) => o.action)).toEqual(['REMOVED']);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('never removes a lock whose journal is open on this host, nor without /proc', () => {
    const dir = runtimeDir();
    const lock = path.join(dir, 'entry-mutations-a-testnet.jsonl.lock');
    fs.writeFileSync(lock, lockLine(1, 'old-container'));
    fs.writeFileSync(`${lock}.takeover`, '');

    const held = unlockJournals(
      dir,
      { apply: true, confirmOwnerStopped: true },
      deps({ openHandleHolders: () => [777] }),
    );
    expect(held.map((o) => [o.inspection.verdict, o.action])).toEqual([
      ['HELD_OPEN', 'KEPT'],
      ['HELD_OPEN', 'KEPT'],
    ]);
    const unknown = unlockJournals(
      dir,
      { apply: true, confirmOwnerStopped: true },
      deps({ openHandleHolders: () => null }),
    );
    expect(unknown.every((o) => o.inspection.verdict === 'CANNOT_CHECK_HANDLES')).toBe(true);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it('keeps a takeover guard while its lock is kept', () => {
    const dir = runtimeDir();
    const lock = path.join(dir, 'stop-mutations-a-testnet.jsonl.lock');
    fs.writeFileSync(lock, lockLine(4242, 'host-b'));
    fs.writeFileSync(`${lock}.takeover`, '');
    const outcomes = unlockJournals(dir, { apply: true, confirmOwnerStopped: true }, deps());
    expect(outcomes.map((o) => o.action)).toEqual(['KEPT', 'KEPT']);
    expect(fs.readdirSync(dir)).toHaveLength(2);
  });

  it('does not remove a lock rewritten between inspection and removal', () => {
    const dir = runtimeDir();
    const lock = path.join(dir, 'entry-mutations-a-testnet.jsonl.lock');
    fs.writeFileSync(lock, lockLine(10, 'host-b'));
    let reads = 0;
    const outcomes = unlockJournals(
      dir,
      { apply: true, confirmOwnerStopped: false },
      deps({
        io: {
          readdirSync: fs.readdirSync,
          realpathSync: fs.realpathSync,
          unlinkSync: fs.unlinkSync,
          readFileSync: ((_file: string) =>
            ++reads === 1 ? lockLine(10, 'host-b') : lockLine(11, 'host-b')) as never,
        },
      }),
    );
    expect(outcomes.map((o) => o.action)).toEqual(['CHANGED_MEANWHILE']);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it.runIf(process.platform === 'linux')(
    'sees a live journal held open by a real process through /proc',
    async () => {
      const dir = runtimeDir();
      const journal = new FileBackedExecutionJournal(path.join(dir, 'entry-mutations-x.jsonl'));
      try {
        const lock = path.join(dir, 'entry-mutations-x.jsonl.lock');
        expect(procOpenHandleHolders([lock])).toContain(process.pid);
        // Pretend the CLI is another process: this test process now holds the lock.
        const [inspection] = inspectJournalLocks(dir, { selfPid: -1 });
        expect(inspection.verdict).toBe('HELD_OPEN');
        expect(inspection.holders).toContain(process.pid);
      } finally {
        await journal.close();
      }
      expect(fs.readdirSync(dir)).toEqual(['entry-mutations-x.jsonl']);
    },
  );

  it('CLI: resolves data_dir from --data-dir and reports an empty directory', () => {
    const dir = runtimeDir();
    const result = runUnlockJournals(['--data-dir', path.dirname(dir)]);
    expect(result).toEqual({ text: `No journal locks in ${dir}.`, failed: false });
    expect(UNLOCK_HELP).toContain('--confirm-owner-stopped');
  });
});
