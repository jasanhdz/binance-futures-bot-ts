import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyLayoutMigration,
  formatLayoutPlan,
  LAYOUT_LOCK_FILE,
  LAYOUT_VERSION_FILE,
  MIGRATIONS_LOG_FILE,
  planLayoutMigration,
  readLayoutVersion,
} from './LayoutMigrationRunner';
import { createLegacyLayout, snapshotTree } from '../../testing/legacyLayoutFixture';

const NOW = () => new Date('2026-12-18T09:00:00.000Z');
const ID = '2026-12-18T09-00-00-000Z';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** Micro-burst files of a layout-v2 deployment, next to the portfolio state that stays. */
const MICRO_FILES: Record<string, string> = {
  'data/state/global.json': '{"mode":"IDLE","dailyRisk":{"tradesToday":1}}',
  'data/state/symbols/BTCUSDT.json': '{"mode":"LONG_RIDE","positionOwner":"BOT"}',
  'data/runtime/entry-mutations-binance-futures-bot-primary-production.jsonl': '{"e":1}\n',
  'data/runtime/entry-mutations-binance-futures-bot-primary-production.jsonl.lock': '{"pid":1}',
  'data/runtime/stop-mutations-binance-futures-bot-primary-production.jsonl': '{"s":1}\n',
  'data/runtime/close-mutations-binance-futures-bot-primary-production.jsonl': '{"c":1}\n',
  'data/runtime/micro-net-loss/micro-net-loss-binance-key-abc-production.sqlite': 'SQLITE',
  'data/runtime/strategy-loss/micro_burst.json': '{"losses":0}',
  'data/strategy-telemetry/events-v2.jsonl': '{"t":1}\n',
  'data/strategy-blackbox/strategy-decisions/decisions-v2.jsonl': '{"d":1}\n',
  'data/micro-burst/micro_burst_research.sqlite': 'ARCHIVE',
  'logs/trade-history/trades-2026-12-01.jsonl': '{"trade":1}\n',
  'logs/micro-burst/shadow-signals/signals-2026-12-01.jsonl': '{"signal":1}\n',
};
const KEPT_FILES: Record<string, string> = {
  'data/trend-ensemble/state.json': '{"equity":10000}',
  'data/trend-ensemble/live/orders.jsonl': '{"order":1}\n',
  'data/funding-xs/days.jsonl': '{"day":1}\n',
  'data/boot-history.json': '[1]',
  'logs/history-2026-12-17.log': '{"msg":"x"}\n',
};

function v2Layout(extra: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-v3-'));
  roots.push(root);
  const files = { ...MICRO_FILES, ...KEPT_FILES, 'data/.layout-version': '2\n', ...extra };
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return { root, dataDir: path.join(root, 'data'), logsDir: path.join(root, 'logs'), files };
}

/** The tree a successful v2 -> v3 migration must produce (log aside). */
function expectedTree(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [relative, content] of Object.entries(files)) {
    if (relative === 'data/.layout-version') continue;
    const [rootName, ...rest] = relative.split('/');
    out[relative in MICRO_FILES ? `${rootName}/legacy-backup/${ID}/${rest.join('/')}` : relative] =
      content;
  }
  out[`data/${LAYOUT_VERSION_FILE}`] = '3\n';
  return out;
}

function withoutLog(tree: Record<string, string>): Record<string, string> {
  const copy = { ...tree };
  delete copy[`data/${MIGRATIONS_LOG_FILE}`];
  return copy;
}

describe('layout migration v2 -> v3 (retire micro-burst)', () => {
  it('plans to archive every micro-burst path and nothing else, without touching disk', () => {
    const { root, dataDir, logsDir } = v2Layout();
    const before = snapshotTree(root);
    const plan = planLayoutMigration({ dataDir, logsDir });
    expect(plan).toMatchObject({ currentVersion: 2, targetVersion: 3, conflicts: [] });
    const v3 = plan.migrations.find((m) => m.version === 3)!;
    expect(
      v3.actions.map((a) => (a.kind === 'remove-empty-dir' ? `rmdir ${a.dir}` : a.from)),
    ).toEqual([
      'state',
      'strategy-telemetry',
      'strategy-blackbox',
      'micro-burst',
      'runtime/close-mutations-binance-futures-bot-primary-production.jsonl',
      'runtime/entry-mutations-binance-futures-bot-primary-production.jsonl',
      'runtime/entry-mutations-binance-futures-bot-primary-production.jsonl.lock',
      'runtime/micro-net-loss',
      'runtime/stop-mutations-binance-futures-bot-primary-production.jsonl',
      'runtime/strategy-loss',
      'rmdir runtime',
      'trade-history',
      'micro-burst',
    ]);
    expect(JSON.stringify(v3.actions)).not.toMatch(/trend-ensemble|funding-xs|boot-history/);
    expect(formatLayoutPlan(plan, { dataDir, logsDir })).toContain(
      'archive  <data_dir>/state -> <data_dir>/legacy-backup/<id>/state',
    );
    expect(snapshotTree(root)).toEqual(before);
  });

  it('archives (never deletes) the micro-burst state and keeps the portfolios', () => {
    const { root, dataDir, logsDir, files } = v2Layout();
    const result = applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    expect(result).toMatchObject({ changed: true, migrationId: ID });
    expect(withoutLog(snapshotTree(root))).toEqual(expectedTree(files));
    expect(fs.existsSync(path.join(dataDir, 'runtime'))).toBe(false);
    expect(readLayoutVersion(dataDir)).toBe(3);
    const log = fs.readFileSync(path.join(dataDir, MIGRATIONS_LOG_FILE), 'utf8');
    expect(log).toContain(`${ID} layout version 3 (retire-micro-burst)`);
    // A restart finds nothing to do.
    const again = applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    expect(again.changed).toBe(false);
  });

  it('leaves unknown files under runtime/ (and the directory) in place', () => {
    const { dataDir, logsDir } = v2Layout({ 'data/runtime/operator-notes.txt': 'keep me' });
    const plan = planLayoutMigration({ dataDir, logsDir });
    const v3 = plan.migrations.find((m) => m.version === 3)!;
    expect(v3.unrecognized).toEqual([{ root: 'data', path: 'runtime/operator-notes.txt' }]);
    expect(v3.actions.some((a) => a.kind === 'remove-empty-dir')).toBe(false);
    applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    expect(fs.readdirSync(path.join(dataDir, 'runtime'))).toEqual(['operator-notes.txt']);
  });

  it('completes after a crash at any step, never losing a file', () => {
    const reference = v2Layout();
    const steps: string[] = [];
    applyLayoutMigration(reference, { now: NOW, beforeStep: (s) => void steps.push(s) });
    const expected = withoutLog(snapshotTree(reference.root));
    expect(steps.length).toBeGreaterThanOrEqual(12);

    for (let crashAt = 0; crashAt < steps.length; crashAt += 1) {
      const { root, dataDir, logsDir, files } = v2Layout();
      let seen = 0;
      expect(() =>
        applyLayoutMigration(
          { dataDir, logsDir },
          {
            now: NOW,
            beforeStep: () => {
              if (seen++ === crashAt) throw new Error('SIMULATED_CRASH');
            },
          },
        ),
      ).toThrow('SIMULATED_CRASH');
      const contents = new Set(Object.values(snapshotTree(root)));
      for (const [relative, content] of Object.entries(files))
        if (relative !== 'data/.layout-version') expect(contents.has(content)).toBe(true);
      expect(fs.existsSync(path.join(dataDir, LAYOUT_LOCK_FILE))).toBe(false);

      const resumed = applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
      expect(resumed.changed).toBe(true);
      expect(withoutLog(snapshotTree(root))).toEqual(expected);
    }
  });

  it('takes a legacy v1 tree to v3 in one start (v3 sees what v2 just moved)', () => {
    const layout = createLegacyLayout();
    roots.push(layout.root);
    applyLayoutMigration(layout, { now: NOW });
    expect(readLayoutVersion(layout.dataDir)).toBe(3);
    const tree = snapshotTree(layout.root);
    expect(Object.keys(tree).some((name) => name.startsWith('data/state/'))).toBe(false);
    expect(tree[`data/legacy-backup/${ID}/state/global.json`]).toBeDefined();
    expect(tree[`data/legacy-backup/${ID}/state/symbols/BTCUSDT.json`]).toContain('AEGIS');
    expect(Object.keys(tree).some((name) => name.startsWith('logs/trade-history/'))).toBe(false);
    expect(planLayoutMigration(layout).pending).toBe(false);
  });

  it('refuses a layout newer than this build', () => {
    const { dataDir, logsDir } = v2Layout({ 'data/.layout-version': '4\n' });
    expect(() => planLayoutMigration({ dataDir, logsDir })).toThrow('LAYOUT_VERSION_UNSUPPORTED');
  });
});
