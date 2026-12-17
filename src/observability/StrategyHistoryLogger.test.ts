import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StrategyHistoryLogger } from './StrategyHistoryLogger';
import { generateStrategyTradeId } from '../persistence/TradeHistoryLogger';

describe('StrategyHistoryLogger', () => {
  it('emits only canonical Micro identifiers for new trades', () => {
    expect(generateStrategyTradeId('MICRO_BURST', 'ETHUSDT')).toMatch(/^MICRO-BURST-ETHUSDT-/);
  });
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'strategy-history-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('writes deterministic generic JSONL while preserving event order', async () => {
    const logger = new StrategyHistoryLogger({ baseDir: tempDir });
    await logger.logSignal({
      timestamp: '2026-08-26T10:15:00.000Z',
      symbol: 'ETHUSDT',
      strategy: 'MICRO_BURST',
      mode: 'SHADOW',
      executed: false,
    });
    await logger.logTradeEvent({
      timestamp: '2026-08-26T10:15:00.001Z',
      symbol: 'ETHUSDT',
      strategy: 'MICRO_BURST',
      mode: 'SHADOW',
      event: 'SIGNAL_RECEIVED',
    });

    const golden = await fs.readFile(
      path.join(__dirname, 'fixtures', 'strategy-history-signal.golden.jsonl'),
      'utf8',
    );
    await expect(fs.readFile(path.join(tempDir, 'signals-2026-08-26.jsonl'), 'utf8')).resolves.toBe(
      golden,
    );
    await expect(
      fs.readFile(path.join(tempDir, 'trade-events-2026-08-26.jsonl'), 'utf8'),
    ).resolves.toContain('"event":"SIGNAL_RECEIVED"');
  });
});
