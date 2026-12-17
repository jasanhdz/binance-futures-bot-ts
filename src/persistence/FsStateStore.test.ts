import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FsStateStore } from './FsStateStore';

describe('FsStateStore', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-state-'));
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('round-trips daily risk state', async () => {
    const state = new FsStateStore('default', 'test', directory);
    state.set({
      dailyRisk: {
        dayKey: 20600,
        tradesToday: 2,
        strategyTradesToday: { MICRO_BURST: 2 },
        dailyStartBalance: 20,
      },
    });
    await state.flush();

    expect(new FsStateStore('default', 'test', directory).get().dailyRisk).toEqual({
      dayKey: 20600,
      tradesToday: 2,
      strategyTradesToday: { MICRO_BURST: 2 },
      dailyStartBalance: 20,
    });
  });

  it('combines persisted Micro counters at the read boundary without changing historical IDs or file bytes', async () => {
    const file = path.join(directory, 'state_TEST.json');
    const original = JSON.stringify({
      mode: 'IDLE',
      lastStrategy: 'MICRO_BURST_V1',
      lastTradeId: 'MICRO-BURST-V1-ETHUSDT-1',
      lastOrderId: '123',
      marketOpenAmbiguous: true,
      microBurstPnlUnverified: true,
      dailyRisk: {
        dayKey: 20600,
        tradesToday: 5,
        strategyTradesToday: { MICRO_BURST_V1: 3, MICRO_BURST: 2 },
      },
    });
    await fs.writeFile(file, original);
    const restored = new FsStateStore('default', 'test', directory).get();
    expect(restored.dailyRisk?.strategyTradesToday).toEqual({ MICRO_BURST: 5 });
    expect(restored).toMatchObject({
      lastStrategy: 'MICRO_BURST_V1',
      lastTradeId: 'MICRO-BURST-V1-ETHUSDT-1',
      lastOrderId: '123',
      marketOpenAmbiguous: true,
      microBurstPnlUnverified: true,
    });
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('preserves the stop submission latch across a fresh store instance', async () => {
    const state = new FsStateStore('default', 'test', directory);
    const submission = { attemptedAt: 1234, stopPrice: 99, tradeId: 'micro-1' };
    state.set({ microProtectionBlocked: true, microStopSubmission: submission });
    await state.flush();
    expect(new FsStateStore('default', 'test', directory).get()).toMatchObject({
      microProtectionBlocked: true,
      microStopSubmission: submission,
    });
  });

  it.each([
    { attemptedAt: -1, stopPrice: 99 },
    { attemptedAt: 1234, stopPrice: 0 },
    { attemptedAt: '1234', stopPrice: 99 },
    null,
  ])('rejects malformed persisted stop submission %j', async (microStopSubmission) => {
    await fs.writeFile(
      path.join(directory, 'state_TEST.json'),
      JSON.stringify({ mode: 'LONG_RIDE', microStopSubmission }),
    );
    expect(() => new FsStateStore('default', 'test', directory)).toThrow('BOT_STATE_LOAD_FAILED');
  });

  it('reports a failed background save through the injected logger (child stores too)', async () => {
    const logger = { error: vi.fn() };
    const state = new FsStateStore('default', 'test', directory, logger);
    const child = state.forSymbol('ETHUSDT');
    // A directory in place of the temp file makes the write fail.
    await fs.mkdir(path.join(directory, 'state_TEST_DEFAULT_ETHUSDT.json.tmp'));
    child.set({ lastTradeId: 'x' });
    await expect(child.flush()).rejects.toThrow();
    expect(logger.error).toHaveBeenCalledWith(
      'state_save_failed',
      expect.objectContaining({ path: path.join(directory, 'state_TEST_DEFAULT_ETHUSDT.json') }),
    );
  });

  it('flushes pending writes and keeps child stores in the custom directory', async () => {
    const state = new FsStateStore('default', 'test', directory);
    const child = state.forSymbol?.('ethusdt');
    expect(state.forSymbol('ETHUSDT')).toBe(child);
    expect(child).toBeDefined();
    child?.set({ lastTradeId: 'child-trade' });

    await child?.flush?.();

    expect(
      JSON.parse(
        await fs.readFile(path.join(directory, 'state_TEST_DEFAULT_ETHUSDT.json'), 'utf8'),
      ),
    ).toEqual(expect.objectContaining({ lastTradeId: 'child-trade' }));
  });

  it.each([
    null,
    {},
    { deadlineAt: 1 },
    { clientOrderId: 'wrong' },
    { tradeId: 'other' },
    { entryOrderId: 'other' },
    { startedAt: -1 },
    { recoveryRequested: 'true' },
  ])('rejects malformed or cross-trade durable uncertainty %j', async (patch) => {
    const pending = {
      tradeId: 'trade',
      entryOrderId: '42',
      clientOrderId: `bot_sl_${'a'.repeat(28)}`,
      startedAt: 1000,
      deadlineAt: 31000,
      recoveryRequested: false,
    };
    await fs.writeFile(
      path.join(directory, 'state_TEST.json'),
      JSON.stringify({
        mode: 'SHORT_RIDE',
        lastTradeId: 'trade',
        lastOrderId: '42',
        microStopUncertainty:
          patch === null ? null : Object.keys(patch).length ? { ...pending, ...patch } : {},
      }),
    );
    expect(() => new FsStateStore('default', 'test', directory)).toThrow('BOT_STATE_LOAD_FAILED');
  });

  it('fails closed for corrupt or incompatible state', async () => {
    await fs.writeFile(path.join(directory, 'state_TEST.json'), '{not-json');
    expect(() => new FsStateStore('default', 'test', directory)).toThrow('BOT_STATE_LOAD_FAILED');

    await fs.writeFile(path.join(directory, 'state_TEST.json'), JSON.stringify({ mode: 'BROKEN' }));
    expect(() => new FsStateStore('default', 'test', directory)).toThrow('BOT_STATE_LOAD_FAILED');
  });
});
