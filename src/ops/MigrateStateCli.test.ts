import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrateState } from './MigrateStateCli';
import { createLegacyLayout, snapshotTree } from '../testing/legacyLayoutFixture';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function layout() {
  const created = createLegacyLayout();
  roots.push(created.root);
  return created;
}

describe('ops:migrate-state', () => {
  it('prints the plan and changes nothing without --apply', () => {
    const { root, dataDir, logsDir } = layout();
    const before = snapshotTree(root);
    const { text, exitCode } = runMigrateState(['--data-dir', dataDir, '--logs-dir', logsDir]);
    expect(exitCode).toBe(0);
    expect(text).toContain('State layout: version 1 (target 3)');
    expect(text).toContain(
      'move     <logs_dir>/aegis/turbo_trades_2026-08-02.jsonl -> <logs_dir>/trade-history/trades-2026-08-02.jsonl',
    );
    expect(text).toContain('Dry run: nothing changed');
    expect(snapshotTree(root)).toEqual(before);
  });

  it('applies with --apply and then reports nothing to migrate', () => {
    const { dataDir, logsDir } = layout();
    const args = ['--data-dir', dataDir, '--logs-dir', logsDir];
    const applied = runMigrateState([...args, '--apply']);
    expect(applied.exitCode).toBe(0);
    expect(applied.text).toContain('Applied (migration ');
    // v2 named it, v3 retired it (micro-burst state): archived, never deleted.
    expect(fs.existsSync(path.join(dataDir, 'state'))).toBe(false);
    const [backup] = fs.readdirSync(path.join(dataDir, 'legacy-backup'));
    expect(fs.existsSync(path.join(dataDir, 'legacy-backup', backup, 'state', 'global.json'))).toBe(
      true,
    );
    expect(runMigrateState(args).text).toContain('Nothing to migrate');
  });

  it('exits 2 on a conflict, with or without --apply', () => {
    const { root, dataDir, logsDir } = layout();
    fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'state', 'global.json'), '{"mode":"IDLE"}');
    const before = snapshotTree(root);
    const args = ['--data-dir', dataDir, '--logs-dir', logsDir];
    expect(runMigrateState(args).exitCode).toBe(2);
    expect(runMigrateState([...args, '--apply']).exitCode).toBe(2);
    expect(snapshotTree(root)).toEqual(before);
  });
});
