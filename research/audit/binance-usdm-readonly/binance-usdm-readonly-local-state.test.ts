import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanLocalState } from './binance-usdm-readonly-audit';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function dataDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-local-state-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'state', 'symbols'), { recursive: true });
  return root;
}

describe('scanLocalState', () => {
  it('reads the per-symbol state of the current layout', () => {
    const dir = dataDir();
    const symbols = path.join(dir, 'state', 'symbols');
    fs.writeFileSync(path.join(symbols, 'BTCUSDT.json'), '{"mode":"LONG_RIDE"}');
    fs.writeFileSync(
      path.join(symbols, 'ETHUSDT.json'),
      '{"mode":"IDLE","lastBracketStatus":"pending"}',
    );
    fs.writeFileSync(path.join(dir, 'state', 'global.json'), '{"mode":"IDLE"}');
    expect(scanLocalState(dir)).toEqual({
      state_file_count: 2,
      managed_position_count: 1,
      pending_order_count: 1,
      mutation_in_flight: false,
      incomplete_state_count: 0,
      managed_position_files: ['BTCUSDT.json'],
      pending_order_files: ['ETHUSDT.json'],
    });
  });

  it('flags unmigrated legacy state files and in-flight writes as untrusted', () => {
    const dir = dataDir();
    fs.writeFileSync(path.join(dir, 'state_PROD_AEGIS_STATE_JSON_BTCUSDT.json'), '{}');
    fs.writeFileSync(path.join(dir, 'state', 'symbols', 'ETHUSDT.json.tmp'), '{');
    const summary = scanLocalState(dir);
    expect(summary.incomplete_state_count).toBe(1);
    expect(summary.mutation_in_flight).toBe(true);
  });
});
