import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyLayoutMigration,
  formatLayoutPlan,
  LAYOUT_LOCK_FILE,
  LAYOUT_PROGRESS_FILE,
  LAYOUT_VERSION_FILE,
  MIGRATIONS_LOG_FILE,
  planLayoutMigration,
  readLayoutVersion,
  type ApplyOptions,
} from './LayoutMigrationRunner';
import { legacyDataStateFiles } from './v2NeutralNames';
import {
  createLegacyLayout,
  LEGACY_DATES,
  LEGACY_SYMBOLS,
  snapshotTree,
} from '../../testing/legacyLayoutFixture';
import { FsStateStore } from '../FsStateStore';
import { readStrategyClosedTradeOutcomes } from '../ClosedTradeHistoryReader';
import { tradeHistoryDir } from '../TradeHistoryLogger';
import { resolveStrategyOwnership } from '../../strategies/StrategyPositionOwnership';

const NOW = () => new Date('2026-12-17T10:00:00.000Z');
const ID = '2026-12-17T10-00-00-000Z';
const BACKUP = `data/legacy-backup/${ID}`;

const roots: string[] = [];
function fixture() {
  const layout = createLegacyLayout();
  roots.push(layout.root);
  return layout;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** The tree a successful migration of the fixture must produce. */
function expectedTree(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [relative, content] of Object.entries(files)) {
    const name = path.basename(relative);
    let target = relative;
    const symbol = /^state_PROD_AEGIS_STATE_JSON_([A-Z0-9_]+)\.json$/.exec(name);
    const history = /^(turbo_signals|turbo_trades|turbo_trade_events|account_snapshots)_(.+)$/.exec(
      name,
    );
    if (relative === 'data/state_PROD_AEGIS_STATE_JSON.json') target = 'data/state/global.json';
    else if (symbol && relative.startsWith('data/'))
      target = `data/state/symbols/${symbol[1]}.json`;
    else if (/^data\/(state_PROD|phantom_)/.test(relative) || name.startsWith('aegis_consecutive'))
      target = `${BACKUP}/${relative.slice('data/'.length)}`;
    else if (history) {
      const prefix = {
        turbo_signals: 'signals',
        turbo_trades: 'trades',
        turbo_trade_events: 'trade-events',
        account_snapshots: 'account-snapshots',
      }[history[1]];
      target = `logs/trade-history/${prefix}-${history[2]}`;
    }
    out[target] = content;
  }
  out[`data/${LAYOUT_VERSION_FILE}`] = '2\n';
  return out;
}

function withoutLog(tree: Record<string, string>): Record<string, string> {
  const copy = { ...tree };
  delete copy[`data/${MIGRATIONS_LOG_FILE}`];
  return copy;
}

describe('layout migration v1 -> v2 (neutral names)', () => {
  it('plans the moves of a realistic legacy tree without touching it', () => {
    const { root, dataDir, logsDir } = fixture();
    const before = snapshotTree(root);
    const plan = planLayoutMigration({ dataDir, logsDir });

    expect(plan.currentVersion).toBe(1);
    expect(plan.targetVersion).toBe(2);
    expect(plan.conflicts).toEqual([]);
    const actions = plan.migrations[0].actions;
    const moves = actions.filter((a) => a.kind === 'move');
    expect(moves).toContainEqual({
      kind: 'move',
      root: 'data',
      from: 'state_PROD_AEGIS_STATE_JSON.json',
      to: 'state/global.json',
    });
    expect(moves).toContainEqual({
      kind: 'move',
      root: 'data',
      from: 'state_PROD_AEGIS_STATE_JSON_BTCUSDT.json',
      to: 'state/symbols/BTCUSDT.json',
    });
    expect(moves).toContainEqual({
      kind: 'move',
      root: 'logs',
      from: 'aegis/turbo_trade_events_2026-08-02.jsonl',
      to: 'trade-history/trade-events-2026-08-02.jsonl',
    });
    expect(moves).toHaveLength(1 + LEGACY_SYMBOLS.length + 4 * LEGACY_DATES.length);
    expect(actions.filter((a) => a.kind === 'archive').map((a) => a.from)).toEqual(
      expect.arrayContaining([
        'state_PROD.json',
        'state_PROD_PHANTOM_STATE_JSON.json',
        'state_PROD_AEGIS_STATE_JSON_SUIUSDT.json.bak-20260902232844',
        'state_PROD_AEGIS_STATE_JSON_ETHUSDT.json.tmp',
        'phantom_v9_ts_data.json',
        'runtime/aegis_consecutive_loss_state.json',
      ]),
    );
    expect(actions.filter((a) => a.kind === 'archive')).toHaveLength(6);
    expect(actions.at(-1)).toEqual({ kind: 'remove-empty-dir', root: 'logs', dir: 'aegis' });
    // Neutral files are not part of the plan.
    const touched = JSON.stringify(actions);
    for (const name of ['orders_book', 'boot-history', 'mutations', 'trend-ensemble', 'history-'])
      expect(touched).not.toContain(name);

    const text = formatLayoutPlan(plan, { dataDir, logsDir });
    expect(text).toContain(
      'move     <data_dir>/state_PROD_AEGIS_STATE_JSON.json -> <data_dir>/state/global.json',
    );
    expect(text).toContain('Conflicts: none');
    expect(snapshotTree(root)).toEqual(before);
    expect(fs.existsSync(path.join(dataDir, LAYOUT_VERSION_FILE))).toBe(false);
  });

  it('applies the plan: renames, archives, version marker and log; data keeps loading', async () => {
    const { root, dataDir, logsDir, files } = fixture();
    const result = applyLayoutMigration({ dataDir, logsDir }, { now: NOW });

    expect(result).toMatchObject({ changed: true, migrationId: ID });
    expect(withoutLog(snapshotTree(root))).toEqual(expectedTree(files));
    expect(fs.existsSync(path.join(logsDir, 'aegis'))).toBe(false);
    expect(readLayoutVersion(dataDir)).toBe(2);
    const log = fs.readFileSync(path.join(dataDir, MIGRATIONS_LOG_FILE), 'utf8');
    expect(log).toContain(`${ID} start: layout v1 -> v2`);
    expect(log).toContain('moved <data_dir>/state_PROD_AEGIS_STATE_JSON_BTCUSDT.json');
    expect(log.trim().split('\n').at(-1)).toContain('done');
    expect(legacyDataStateFiles(dataDir)).toEqual([]);

    // Readers of the new layout see the migrated data, legacy identifiers untouched.
    const store = FsStateStore.forDataDir(dataDir);
    const btc = store.forSymbol('BTCUSDT').get();
    expect(btc).toMatchObject({ positionOwner: 'AEGIS', lastStrategy: 'AEGIS_TURBO' });
    expect(resolveStrategyOwnership(btc)).toEqual({
      status: 'LEGACY_RETIRED',
      legacyStrategy: 'AEGIS_TURBO',
    });
    expect(store.get().dailyRisk?.tradesToday).toBe(2);
    const outcomes = await readStrategyClosedTradeOutcomes(tradeHistoryDir(logsDir), 'MICRO_LIVE');
    expect(outcomes).toHaveLength(LEGACY_DATES.length);
  });

  it('is idempotent: a second run changes nothing', () => {
    const { root, dataDir, logsDir } = fixture();
    applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    const after = snapshotTree(root);
    const again = applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    expect(again.changed).toBe(false);
    expect(again.plan.pending).toBe(false);
    expect(snapshotTree(root)).toEqual(after);
    expect(formatLayoutPlan(again.plan, { dataDir, logsDir })).toContain('Nothing to migrate');
  });

  const exdev = (): ApplyOptions['rename'] => () => {
    throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
  };

  it('copies across devices (EXDEV) and keeps the originals in legacy-backup', () => {
    const { root, dataDir, logsDir, files } = fixture();
    applyLayoutMigration({ dataDir, logsDir }, { now: NOW, rename: exdev() });
    const tree = snapshotTree(root);
    const expected = expectedTree(files);
    for (const [relative, content] of Object.entries(expected))
      expect(tree[relative]).toBe(content);
    expect(tree[`${BACKUP}/state_PROD_AEGIS_STATE_JSON_BTCUSDT.json`]).toBe(
      files['data/state_PROD_AEGIS_STATE_JSON_BTCUSDT.json'],
    );
    expect(tree[`logs/legacy-backup/${ID}/aegis/turbo_trades_2026-08-02.jsonl`]).toBe(
      files['logs/aegis/turbo_trades_2026-08-02.jsonl'],
    );
    expect(Object.keys(tree).some((name) => name.endsWith('.migrating'))).toBe(false);
  });

  describe.each([
    ['rename', undefined],
    ['cross-device copy', exdev()],
  ])('crash-safety (%s)', (_label, rename) => {
    it('completes correctly when re-run after a crash at any step, never losing a file', () => {
      const reference = fixture();
      const steps: string[] = [];
      applyLayoutMigration(reference, {
        now: NOW,
        rename,
        beforeStep: (s) => void steps.push(s),
      });
      const expected = withoutLog(snapshotTree(reference.root));
      expect(steps.length).toBeGreaterThanOrEqual(30);

      for (let crashAt = 0; crashAt < steps.length; crashAt += 1) {
        const { root, dataDir, logsDir, files } = fixture();
        let seen = 0;
        expect(() =>
          applyLayoutMigration(
            { dataDir, logsDir },
            {
              now: NOW,
              rename,
              beforeStep: () => {
                if (seen++ === crashAt) throw new Error('SIMULATED_CRASH');
              },
            },
          ),
        ).toThrow('SIMULATED_CRASH');
        // Every original content is still somewhere on disk after the crash.
        const contents = new Set(Object.values(snapshotTree(root)));
        for (const content of Object.values(files)) expect(contents.has(content)).toBe(true);
        expect(fs.existsSync(path.join(dataDir, LAYOUT_LOCK_FILE))).toBe(false);

        const resumed = applyLayoutMigration({ dataDir, logsDir }, { now: NOW, rename });
        expect(resumed.changed).toBe(true);
        expect(withoutLog(snapshotTree(root))).toEqual(expected);
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('resumes with the id of the interrupted run (one backup directory)', () => {
    const { root, dataDir, logsDir } = fixture();
    let calls = 0;
    expect(() =>
      applyLayoutMigration(
        { dataDir, logsDir },
        {
          now: NOW,
          beforeStep: (step) => {
            if (step.startsWith('backup') && calls++ === 2) throw new Error('SIMULATED_CRASH');
          },
        },
      ),
    ).toThrow('SIMULATED_CRASH');
    expect(fs.existsSync(path.join(dataDir, LAYOUT_PROGRESS_FILE))).toBe(true);
    applyLayoutMigration({ dataDir, logsDir }, { now: () => new Date('2027-01-01T00:00:00Z') });
    expect(fs.readdirSync(path.join(dataDir, 'legacy-backup'))).toEqual([ID]);
    expect(fs.existsSync(path.join(dataDir, LAYOUT_PROGRESS_FILE))).toBe(false);
    expect(snapshotTree(root)[`data/${LAYOUT_VERSION_FILE}`]).toBe('2\n');
  });

  it('refuses a conflict (old and new differ) without changing anything', () => {
    const { root, dataDir, logsDir } = fixture();
    fs.mkdirSync(path.join(dataDir, 'state', 'symbols'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'state', 'symbols', 'ETHUSDT.json'), '{"mode":"IDLE"}');
    const before = snapshotTree(root);

    const plan = planLayoutMigration({ dataDir, logsDir });
    expect(plan.conflicts).toEqual([
      {
        root: 'data',
        from: 'state_PROD_AEGIS_STATE_JSON_ETHUSDT.json',
        to: path.join('state', 'symbols', 'ETHUSDT.json'),
      },
    ]);
    expect(formatLayoutPlan(plan, { dataDir, logsDir })).toContain('CONFLICTS (1)');
    expect(() => applyLayoutMigration({ dataDir, logsDir }, { now: NOW })).toThrow(
      'LAYOUT_MIGRATION_CONFLICT',
    );
    expect(snapshotTree(root)).toEqual(before);
  });

  it('archives the old file when an identical new one already exists', () => {
    const { dataDir, logsDir, files } = fixture();
    const content = files['data/state_PROD_AEGIS_STATE_JSON_ETHUSDT.json'];
    fs.mkdirSync(path.join(dataDir, 'state', 'symbols'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'state', 'symbols', 'ETHUSDT.json'), content);
    applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    expect(
      fs.readFileSync(
        path.join(dataDir, 'legacy-backup', ID, 'state_PROD_AEGIS_STATE_JSON_ETHUSDT.json'),
        'utf8',
      ),
    ).toBe(content);
    expect(fs.readFileSync(path.join(dataDir, 'state', 'symbols', 'ETHUSDT.json'), 'utf8')).toBe(
      content,
    );
  });

  it('migrates legacy files that reappear after the version marker (restored backup)', () => {
    const { dataDir, logsDir } = fixture();
    applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    fs.writeFileSync(path.join(dataDir, 'state_PROD_AEGIS_STATE_JSON_TRXUSDT.json'), '{}');
    const plan = planLayoutMigration({ dataDir, logsDir });
    expect(plan.currentVersion).toBe(2);
    expect(plan.pending).toBe(true);
    applyLayoutMigration({ dataDir, logsDir }, { now: () => new Date('2027-01-01T00:00:00Z') });
    expect(fs.existsSync(path.join(dataDir, 'state', 'symbols', 'TRXUSDT.json'))).toBe(true);
  });

  it('keeps unrecognised files and their legacy directory in place', () => {
    const { dataDir, logsDir } = fixture();
    fs.writeFileSync(path.join(logsDir, 'aegis', 'notes.txt'), 'operator notes');
    const plan = planLayoutMigration({ dataDir, logsDir });
    expect(plan.migrations[0].unrecognized).toEqual([{ root: 'logs', path: 'aegis/notes.txt' }]);
    expect(plan.migrations[0].actions.some((a) => a.kind === 'remove-empty-dir')).toBe(false);
    applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    expect(fs.readdirSync(path.join(logsDir, 'aegis'))).toEqual(['notes.txt']);
    expect(planLayoutMigration({ dataDir, logsDir }).pending).toBe(false);
  });

  it('marks a fresh install as current without migrating anything', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-fresh-'));
    roots.push(root);
    const dataDir = path.join(root, 'data');
    const logsDir = path.join(root, 'logs');
    expect(planLayoutMigration({ dataDir, logsDir }).pending).toBe(true);
    expect(fs.existsSync(dataDir)).toBe(false);
    applyLayoutMigration({ dataDir, logsDir }, { now: NOW });
    expect(readLayoutVersion(dataDir)).toBe(2);
    expect(fs.readdirSync(dataDir).sort()).toEqual([LAYOUT_VERSION_FILE, MIGRATIONS_LOG_FILE]);
  });

  it('refuses a layout newer than this build and an invalid version marker', () => {
    const { dataDir, logsDir } = fixture();
    fs.writeFileSync(path.join(dataDir, LAYOUT_VERSION_FILE), '3\n');
    expect(() => planLayoutMigration({ dataDir, logsDir })).toThrow('LAYOUT_VERSION_UNSUPPORTED');
    fs.writeFileSync(path.join(dataDir, LAYOUT_VERSION_FILE), 'two\n');
    expect(() => applyLayoutMigration({ dataDir, logsDir })).toThrow('LAYOUT_VERSION_INVALID');
  });

  it('refuses while another live process holds the lock and takes over a dead holder', () => {
    const { dataDir, logsDir } = fixture();
    const lock = path.join(dataDir, LAYOUT_LOCK_FILE);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, host: os.hostname() }));
    expect(() => applyLayoutMigration({ dataDir, logsDir }, { now: NOW })).toThrow(
      'LAYOUT_MIGRATION_LOCKED',
    );
    expect(fs.existsSync(path.join(dataDir, 'state'))).toBe(false);

    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, host: os.hostname() }));
    expect(applyLayoutMigration({ dataDir, logsDir }, { now: NOW }).changed).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
  });
});
