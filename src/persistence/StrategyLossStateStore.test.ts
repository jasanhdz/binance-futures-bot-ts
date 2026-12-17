import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StrategyLossStateStore } from './StrategyLossStateStore';

describe('StrategyLossStateStore', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'strategy-loss-state-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('keeps invalid-state failure configurable', async () => {
    const statePath = path.join(tempDir, 'state.json');
    await fs.writeFile(statePath, JSON.stringify({ schema_id: 'wrong' }));
    const store = new StrategyLossStateStore({
      strategyId: 'TEST',
      filePath: statePath,
      invalidStateError: 'CUSTOM_LOSS_STATE_INVALID',
    });
    await expect(store.read('LIVE')).rejects.toThrow('CUSTOM_LOSS_STATE_INVALID');
  });
});
