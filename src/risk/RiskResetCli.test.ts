import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runTrendRiskReset } from './RiskResetCli';
import { TrendLiveStore } from '../strategies/trend-ensemble/application/TrendLiveStore';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('risk:reset --trend', () => {
  it('shows and clears the trend live kill-switch latch, requiring a reason', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-reset-trend-'));
    dirs.push(dataDir);
    const store = new TrendLiveStore(path.join(dataDir, 'trend-ensemble', 'live'));
    expect(runTrendRiskReset({ dataDir, actor: 't', statusOnly: false }).action).toBe('NOT_HALTED');
    store.saveHalt({ halted: true, reason: 'MAX_DRAWDOWN', atMs: 1 });
    expect(runTrendRiskReset({ dataDir, actor: 't', statusOnly: true })).toMatchObject({
      action: 'STATUS',
      before: { halted: true, reason: 'MAX_DRAWDOWN' },
    });
    expect(() => runTrendRiskReset({ dataDir, actor: 't', statusOnly: false })).toThrow(/reason/);
    const outcome = runTrendRiskReset({
      dataDir,
      actor: 'owner',
      reason: 'reviewed',
      statusOnly: false,
      now: () => 42,
    });
    expect(outcome.action).toBe('RESET');
    expect(store.loadHalt()).toMatchObject({
      halted: false,
      reason: 'MAX_DRAWDOWN',
      resetAtMs: 42,
      resetReason: 'reviewed',
      resetActor: 'owner',
    });
  });
});
