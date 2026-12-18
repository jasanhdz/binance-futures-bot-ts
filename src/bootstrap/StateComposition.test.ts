import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateStateLayout } from './StateComposition';
import { layoutSummary } from './StartupCheck';
import { createLegacyLayout, snapshotTree } from '../testing/legacyLayoutFixture';
import { readLayoutVersion } from '../persistence/migrations/LayoutMigrationRunner';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function logger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe('startup state layout migration', () => {
  it('migrates a legacy data_dir at startup', () => {
    const layout = createLegacyLayout();
    roots.push(layout.root);
    expect(layoutSummary({ paths: layout })).toMatch(/^State layout: v1 -> v3, \d+ file action/);

    const log = logger();
    migrateStateLayout(layout, log);

    expect(readLayoutVersion(layout.dataDir)).toBe(3);
    // The micro-burst state that v2 named is archived by v3, never deleted.
    expect(fs.existsSync(path.join(layout.dataDir, 'state'))).toBe(false);
    const backups = fs.readdirSync(path.join(layout.dataDir, 'legacy-backup'));
    expect(backups).toHaveLength(1);
    expect(
      fs.readFileSync(
        path.join(layout.dataDir, 'legacy-backup', backups[0], 'state', 'symbols', 'BTCUSDT.json'),
        'utf8',
      ),
    ).toContain('AEGIS-TURBO-BTCUSDT-20260802-101500-000');
    expect(log.warn).toHaveBeenCalledWith(
      'state_layout_migrated',
      expect.objectContaining({ fromVersion: 1, toVersion: 3 }),
    );
    expect(log.info).toHaveBeenCalledWith('state_layout_migration', expect.anything());
    expect(layoutSummary({ paths: layout })).toBe('State layout: v3 (current)');

    // Restart: nothing more to do.
    const again = logger();
    migrateStateLayout(layout, again);
    expect(again.warn).not.toHaveBeenCalled();
  });

  it('refuses to start on a conflict and changes nothing', () => {
    const layout = createLegacyLayout();
    roots.push(layout.root);
    const symbols = path.join(layout.dataDir, 'state', 'symbols');
    fs.mkdirSync(symbols, { recursive: true });
    fs.writeFileSync(path.join(symbols, 'BTCUSDT.json'), '{"mode":"IDLE"}');
    const before = snapshotTree(layout.root);

    expect(layoutSummary({ paths: layout })).toMatch(/^WARNING: state layout has 1 conflict/);
    expect(() => migrateStateLayout(layout, logger())).toThrow('LAYOUT_MIGRATION_CONFLICT');
    expect(snapshotTree(layout.root)).toEqual(before);
  });
});
