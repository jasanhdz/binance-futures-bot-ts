import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  TradeHistoryLogger,
  generateSignalId,
  generateStrategyTradeId,
  getPortfolioSessionId,
} from './TradeHistoryLogger';

describe('TradeHistoryLogger', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'trade-history-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('creates the history directory', async () => {
    const baseDir = path.join(tempDir, 'logs', 'history');
    const logger = new TradeHistoryLogger({ baseDir });

    await logger.logSignal({
      timestamp: '2026-05-06T10:15:00.000Z',
      symbol: 'ETHUSDT',
      strategy: 'MICRO_BURST',
      mode: 'MICRO_SHADOW',
    });

    const stat = await fs.stat(baseDir);
    expect(stat.isDirectory()).toBe(true);
  });

  it('defaults to the historical logs/aegis location for persisted-history continuity', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
    const logger = new TradeHistoryLogger();
    await logger.logSignal({
      timestamp: '2026-05-06T10:15:00.000Z',
      symbol: 'ETHUSDT',
      strategy: 'MICRO_BURST',
      mode: 'MICRO_SHADOW',
    });
    await expect(
      fs.stat(path.join(tempDir, 'logs', 'aegis', 'turbo_signals_2026-05-06.jsonl')),
    ).resolves.toBeTruthy();
  });

  it('writes valid JSONL', async () => {
    const logger = new TradeHistoryLogger({ baseDir: tempDir });

    await logger.logSignal({
      timestamp: '2026-05-06T10:15:00.000Z',
      symbol: 'ETHUSDT',
      strategy: 'MICRO_BURST',
      mode: 'MICRO_LIVE',
      turbo_score: 0.72,
    });

    const content = await fs.readFile(path.join(tempDir, 'turbo_signals_2026-05-06.jsonl'), 'utf8');
    expect(JSON.parse(content.trim())).toMatchObject({ symbol: 'ETHUSDT', turbo_score: 0.72 });
  });

  it('includes symbol', async () => {
    const logger = new TradeHistoryLogger({ baseDir: tempDir });

    await logger.logTradeEvent({
      timestamp: '2026-05-06T10:15:00.000Z',
      symbol: 'BTCUSDT',
      strategy: 'MICRO_BURST',
      mode: 'MICRO_LIVE',
      event: 'GATE_DENIED',
    });

    const content = await fs.readFile(
      path.join(tempDir, 'turbo_trade_events_2026-05-06.jsonl'),
      'utf8',
    );
    expect(JSON.parse(content.trim()).symbol).toBe('BTCUSDT');
  });

  it('uses date files, not symbol files', async () => {
    const logger = new TradeHistoryLogger({ baseDir: tempDir });

    await logger.logSignal({
      timestamp: '2026-05-06T10:15:00.000Z',
      symbol: 'SOLUSDT',
      strategy: 'MICRO_BURST',
      mode: 'MICRO_SHADOW',
    });

    const files = await fs.readdir(tempDir);
    expect(files).toContain('turbo_signals_2026-05-06.jsonl');
    expect(files.some((file) => file.includes('SOLUSDT'))).toBe(false);
  });

  it('does not throw on logging failure', async () => {
    const baseDir = path.join(tempDir, 'not-a-dir');
    await fs.writeFile(baseDir, 'file');
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = new TradeHistoryLogger({ baseDir, logger: log });

    await expect(
      logger.logSignal({
        timestamp: '2026-05-06T10:15:00.000Z',
        symbol: 'ETHUSDT',
        strategy: 'MICRO_BURST',
        mode: 'MICRO_SHADOW',
      }),
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith('trade_history_write_failed', expect.anything());
  });

  it('sanitizes NaN and Infinity', async () => {
    const logger = new TradeHistoryLogger({ baseDir: tempDir });

    await logger.logSignal({
      timestamp: '2026-05-06T10:15:00.000Z',
      symbol: 'ETHUSDT',
      strategy: 'MICRO_BURST',
      mode: 'MICRO_SHADOW',
      turbo_score: Number.NaN,
      metadata: { value: Number.POSITIVE_INFINITY },
    });

    const content = await fs.readFile(path.join(tempDir, 'turbo_signals_2026-05-06.jsonl'), 'utf8');
    const row = JSON.parse(content.trim());
    expect(row.turbo_score).toBeNull();
    expect(row.metadata.value).toBeNull();
  });

  it('preserves retired-strategy attribution on close and lifecycle events of legacy positions', async () => {
    const logger = new TradeHistoryLogger({ baseDir: tempDir });
    const ownership = {
      owner: 'BOT' as const,
      origin: 'BOT' as const,
      ownership_status: 'VERIFIED' as const,
      eligible_for_bot_metrics: true,
      exclusion_reason: null,
    };

    await logger.logTradeClose({
      ...ownership,
      timestamp: '2026-08-26T10:15:00.000Z',
      trade_id: 'MOMENTUM-RIDE-SUIUSDT-1',
      symbol: 'SUIUSDT',
      strategy: 'MOMENTUM_RIDE',
      mode: 'LIVE',
      closed_at: '2026-08-26T10:15:00.000Z',
      exit_reason: 'TEST_EXIT',
      status: 'CLOSED',
      strategy_version: 'legacy-unfrozen',
      code_commit_sha: 'test-sha',
    });
    await logger.logTradeEvent({
      timestamp: '2026-08-26T10:15:00.000Z',
      trade_id: 'MOMENTUM-RIDE-SUIUSDT-1',
      symbol: 'SUIUSDT',
      strategy: 'MOMENTUM_RIDE',
      mode: 'LIVE',
      event: 'TRADE_CLOSED',
    });

    const trades = await fs.readFile(path.join(tempDir, 'turbo_trades_2026-08-26.jsonl'), 'utf8');
    const events = await fs.readFile(
      path.join(tempDir, 'turbo_trade_events_2026-08-26.jsonl'),
      'utf8',
    );
    expect(JSON.parse(trades.trim()).strategy).toBe('MOMENTUM_RIDE');
    expect(JSON.parse(events.trim()).strategy).toBe('MOMENTUM_RIDE');
  });

  it('generates canonical micro trade ids and neutral signal/session ids', () => {
    const timestamp = new Date('2026-08-26T10:15:00.123Z');
    expect(generateStrategyTradeId('MICRO_BURST', 'SUIUSDT', timestamp)).toBe(
      'MICRO-BURST-SUIUSDT-20260826-101500-123',
    );
    expect(generateSignalId('SUIUSDT', timestamp)).toBe('SIGNAL-SUIUSDT-20260826-101500-123');
    expect(getPortfolioSessionId(timestamp)).toBe('SESSION-20260826');
  });
});
