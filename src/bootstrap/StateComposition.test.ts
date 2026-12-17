import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStateStore } from './StateComposition';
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
  it('migrates a legacy data_dir before opening the state store', () => {
    const layout = createLegacyLayout();
    roots.push(layout.root);
    expect(layoutSummary({ paths: layout })).toMatch(/^State layout: v1 -> v2, 27 file action/);

    const log = logger();
    const store = openStateStore(layout, log);

    expect(readLayoutVersion(layout.dataDir)).toBe(2);
    expect(store.forSymbol('BTCUSDT').get()).toMatchObject({
      mode: 'LONG_RIDE',
      positionOwner: 'AEGIS',
      lastTradeId: 'AEGIS-TURBO-BTCUSDT-20260802-101500-000',
    });
    expect(log.warn).toHaveBeenCalledWith(
      'state_layout_migrated',
      expect.objectContaining({ fromVersion: 1, toVersion: 2, actions: 27 }),
    );
    expect(log.info).toHaveBeenCalledWith('state_layout_migration', expect.anything());
    expect(layoutSummary({ paths: layout })).toBe('State layout: v2 (current)');

    // Restart: nothing more to do.
    const again = logger();
    openStateStore(layout, again);
    expect(again.warn).not.toHaveBeenCalled();
  });

  it('refuses to start on a conflict and opens nothing', () => {
    const layout = createLegacyLayout();
    roots.push(layout.root);
    const symbols = path.join(layout.dataDir, 'state', 'symbols');
    fs.mkdirSync(symbols, { recursive: true });
    fs.writeFileSync(path.join(symbols, 'BTCUSDT.json'), '{"mode":"IDLE"}');
    const before = snapshotTree(layout.root);

    expect(layoutSummary({ paths: layout })).toMatch(/^WARNING: state layout has 1 conflict/);
    expect(() => openStateStore(layout, logger())).toThrow('LAYOUT_MIGRATION_CONFLICT');
    expect(snapshotTree(layout.root)).toEqual(before);
  });
});
