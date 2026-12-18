import { describe, expect, it, vi } from 'vitest';
import { BotRuntime, type BotRuntimeDeps } from './BotRuntime';
import { createPublicOnlyExchange } from '../exchange/PublicOnlyExchange';
import type { PortfolioStrategyRuntime } from './DailyPortfolioScheduler';

function logger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function portfolio(name: string, order: string[]): PortfolioStrategyRuntime {
  return {
    name,
    mode: 'shadow',
    start: vi.fn(() => void order.push(`start:${name}`)),
    stop: vi.fn(async () => void order.push(`stop:${name}`)),
    snapshot: vi.fn(() => ({ lastProcessedDay: '2026-12-16' })),
  };
}

function deps(overrides: Partial<BotRuntimeDeps> = {}) {
  const order: string[] = [];
  const exchange = {
    startSession: vi.fn(async () => void order.push('session')),
    stopSession: vi.fn(async () => void order.push('stopSession')),
    getUSDTBalance: vi.fn(async () => 1_000),
    getUSDTAccountSnapshot: vi.fn(async () => ({ walletBalance: 1_000, equityTotal: 1_010 })),
    readOpenPositions: vi.fn(async () => [
      { symbol: 'BTCUSDT', quantity: 0.01, positionSide: 'BOTH' as const },
      { symbol: 'SUIUSDT', quantity: -5, positionSide: 'BOTH' as const },
    ]),
  };
  const log = logger();
  const reportStartup = vi.fn(async () => void order.push('report'));
  const base: BotRuntimeDeps = {
    exchange,
    logger: log,
    portfolioStrategies: [portfolio('trend-ensemble', order), portfolio('funding-xs', order)],
    managedSymbols: ['BTCUSDT'],
    reportStartup,
    heartbeatMs: 5,
    ...overrides,
  };
  return { deps: base, order, exchange, log, reportStartup };
}

describe('BotRuntime', () => {
  it('starts the session first, reports the account, then starts every portfolio', async () => {
    const { deps: d, order, reportStartup, log } = deps();
    const runtime = new BotRuntime(d);
    const started = runtime.start();
    await vi.waitFor(() => expect(runtime.getRuntimeProgress().status).toBe('RUNNING'));
    expect(order).toEqual(['session', 'report', 'start:trend-ensemble', 'start:funding-xs']);
    expect(reportStartup).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({ walletBalance: 1_000, equityTotal: 1_010 }),
        // BTCUSDT belongs to the trend live book; SUIUSDT is external.
        externalPositions: [{ symbol: 'SUIUSDT', quantity: -5, positionSide: 'BOTH' }],
      }),
    );
    expect(log.warn).toHaveBeenCalledWith(
      'external_positions_unmanaged',
      expect.objectContaining({ positions: [expect.objectContaining({ symbol: 'SUIUSDT' })] }),
    );
    expect(runtime.getRuntimeSnapshot()).toEqual({
      isRunning: true,
      portfolioStrategies: {
        'trend-ensemble': { lastProcessedDay: '2026-12-16' },
        'funding-xs': { lastProcessedDay: '2026-12-16' },
      },
    });
    expect(runtime.getDiagnostics()).toMatchObject({
      runtimeProgress: { status: 'RUNNING' },
      portfolioStrategies: { 'trend-ensemble': {} },
    });
    await vi.waitFor(() =>
      expect(runtime.getRuntimeProgress().lastHeartbeatAtMs).toBeGreaterThan(0),
    );

    await runtime.stop();
    await expect(started).resolves.toBeUndefined();
    expect(order.slice(4)).toEqual(['stop:trend-ensemble', 'stop:funding-xs', 'stopSession']);
    expect(runtime.getRuntimeProgress().status).toBe('STOPPED');
    expect(runtime.getRuntimeSnapshot().isRunning).toBe(false);
    // Idempotent.
    await runtime.stop();
    expect(d.portfolioStrategies![0].stop).toHaveBeenCalledTimes(1);
  });

  it('keeps going when the account or the positions cannot be read', async () => {
    const { deps: d, exchange, reportStartup, log } = deps();
    exchange.getUSDTAccountSnapshot.mockRejectedValueOnce(new Error('offline'));
    exchange.readOpenPositions.mockRejectedValueOnce(new Error('offline'));
    const runtime = new BotRuntime(d);
    void runtime.start();
    await vi.waitFor(() => expect(runtime.getRuntimeProgress().status).toBe('RUNNING'));
    expect(reportStartup).toHaveBeenCalledWith(
      expect.objectContaining({ account: {}, externalPositions: [] }),
    );
    expect(log.warn).toHaveBeenCalledWith('startup_open_positions_unavailable', expect.anything());
    await runtime.stop();
  });

  it('never reads positions in a keyless shadow', async () => {
    const order: string[] = [];
    const target = {
      startClock: vi.fn(async () => undefined),
      readOpenPositions: vi.fn(async () => {
        throw new Error('signed');
      }),
    };
    const exchange = createPublicOnlyExchange(target, { paperEquityUsdt: 500 }) as never;
    const reportStartup = vi.fn(async () => undefined);
    const runtime = new BotRuntime({
      exchange,
      logger: logger(),
      portfolioStrategies: [portfolio('trend-ensemble', order)],
      keyless: true,
      reportStartup,
    });
    void runtime.start();
    await vi.waitFor(() => expect(runtime.getRuntimeProgress().status).toBe('RUNNING'));
    expect(target.readOpenPositions).not.toHaveBeenCalled();
    expect(reportStartup).toHaveBeenCalledWith(
      expect.objectContaining({ account: expect.objectContaining({ walletBalance: 500 }) }),
    );
    await runtime.stop();
  });

  it('marks the runtime FAILED when the session cannot start', async () => {
    const { deps: d, exchange } = deps();
    exchange.startSession.mockRejectedValueOnce(new Error('NO_CLOCK'));
    const runtime = new BotRuntime(d);
    await expect(runtime.start()).rejects.toThrow('NO_CLOCK');
    expect(runtime.getRuntimeProgress()).toMatchObject({ status: 'FAILED' });
    expect(d.portfolioStrategies![0].start).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it('a stop during startup starts no portfolio and still resolves start()', async () => {
    const { deps: d, exchange } = deps();
    let release!: () => void;
    exchange.startSession.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => (release = () => resolve(undefined))),
    );
    const runtime = new BotRuntime(d);
    const started = runtime.start();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const stopping = runtime.stop();
    release();
    await stopping;
    await expect(started).resolves.toBeUndefined();
    expect(d.portfolioStrategies![0].start).not.toHaveBeenCalled();
  });
});
