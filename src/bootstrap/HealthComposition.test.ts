import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseBotConfig } from '../config/loadConfig';
import type { TradingRuntimeProgress } from '../runtime/BotRuntime';
import { composeHealth } from './HealthComposition';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const NOW = 1_700_000_000_000;

function harness(
  options: {
    telegram?: boolean;
    alertsTelegram?: boolean;
    microMode?: 'off' | 'shadow';
    marketDataStatus?: string;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-composition-'));
  dirs.push(root);
  const config = parseBotConfig({
    universe: { symbols: ['BTCUSDT'] },
    alerts: { telegram: options.alertsTelegram ?? true, restart_max_boots: 1 },
    ...(options.microMode ? { strategies: { micro_burst: { mode: options.microMode } } } : {}),
  });
  let progress: TradingRuntimeProgress = {
    pid: 42,
    startedAtMs: NOW - 10_000,
    status: 'STARTING',
    startupPhase: 'EXCHANGE_SESSION',
    startupPhaseAtMs: NOW - 9_000,
    loopTicks: 0,
  };
  const diagnostics = vi.fn(() => ({
    status: options.marketDataStatus ?? 'READY',
    runtimeProgress: progress,
    supervision: { lastTickAtMs: progress.lastLoopTickAtMs },
    symbols: [
      {
        symbol: 'BTCUSDT',
        orderBook: { lastUpdateAgeMs: 200 },
        streams: { orderBook: { status: 'open' }, aggTrades: { status: 'open' } },
      },
    ],
  }));
  const sendAlert = vi.fn(async () => undefined);
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const health = composeHealth({
    config,
    paths: { dataDir: path.join(root, 'data'), logsDir: path.join(root, 'logs') },
    logger,
    exchange: { clock: { health: () => ({ offsetMs: 3, syncs: 2, lastSyncAtMs: NOW - 1_000 }) } },
    runtime: { getMarketDataDiagnostics: diagnostics, getRuntimeProgress: () => progress },
    telegram: options.telegram === false ? null : { sendAlert },
    fs: {
      access: async () => undefined,
      statfs: async () => ({ bavail: 100 * 1_024, bsize: 1_048_576, blocks: 200 * 1_024 }),
    },
    now: () => NOW,
  });
  return {
    root,
    health,
    sendAlert,
    logger,
    setProgress: (next: Partial<TradingRuntimeProgress>) => (progress = { ...progress, ...next }),
  };
}

describe('composeHealth', () => {
  it('reports liveness from the runtime progress (503 only once it failed)', () => {
    const { health, setProgress } = harness();
    expect(health.liveness()).toEqual({
      httpStatus: 200,
      body: {
        status: 'ok',
        pid: 42,
        uptimeMs: 10_000,
        runtimeStatus: 'STARTING',
        startupPhase: 'EXCHANGE_SESSION',
      },
    });
    setProgress({ status: 'FAILED', startupError: 'Error: boom' });
    expect(health.liveness()).toMatchObject({
      httpStatus: 503,
      body: { status: 'failed', startupError: 'Error: boom' },
    });
  });

  it('is not ready during startup and ready once the loop runs with fresh data', async () => {
    const { health, setProgress } = harness();
    const starting = await health.readiness();
    expect(starting.httpStatus).toBe(503);
    expect(starting.body).toMatchObject({ status: 'not_ready', ready: false });

    setProgress({ status: 'RUNNING', loopStartedAtMs: NOW - 5_000, lastLoopTickAtMs: NOW - 500 });
    const running = await health.readiness();
    expect(running.httpStatus).toBe(200);
    expect(running.body).toMatchObject({ status: 'ready', ready: true, activeAlerts: [] });
    expect((running.body as { checks: { name: string }[] }).checks.map((c) => c.name)).toEqual([
      'runtime',
      'loop',
      'market_data:BTCUSDT',
      'websocket',
      'clock',
      'storage:journals',
      'storage:logs',
    ]);
  });

  it('does not require market data when micro-burst is off', async () => {
    for (const [microMode, ready] of [
      ['off', true],
      ['shadow', false],
    ] as const) {
      const { health, setProgress } = harness({ microMode, marketDataStatus: 'NOT_READY' });
      setProgress({ status: 'RUNNING', loopStartedAtMs: NOW - 5_000, lastLoopTickAtMs: NOW - 500 });
      const report = await health.readiness();
      expect(report.body).toMatchObject({ ready });
    }
  });

  it('records boots in data_dir and alerts a restart loop through Telegram', async () => {
    const { root, health, sendAlert } = harness();
    health.recordBoot();
    health.recordBoot();
    expect(
      JSON.parse(fs.readFileSync(path.join(root, 'data', 'boot-history.json'), 'utf8')).boots,
    ).toHaveLength(2);
    const conditions = await health.monitor.check();
    expect(conditions.map((condition) => condition.key)).toEqual(['RESTART_LOOP']);
    expect(sendAlert).toHaveBeenCalledWith(expect.stringContaining('[testnet/shadow] 🚨 ALERTA'));
  });

  it('returns the time since the previous boot (startup notice: "reiniciado")', () => {
    const { root, health } = harness();
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'data', 'boot-history.json'),
      JSON.stringify({ boots: [NOW - 3_600_000, NOW - 180_000] }),
    );
    expect(health.recordBoot()).toBe(180_000);
    const first = harness();
    expect(first.health.recordBoot()).toBeUndefined();
  });

  it.each([
    ['Telegram disabled or unconfigured', { telegram: false }],
    ['alerts.telegram off', { alertsTelegram: false }],
  ])('only logs alerts when %s', async (_label, options) => {
    const { health, sendAlert, logger } = harness(options);
    health.recordBoot();
    health.recordBoot();
    await health.monitor.check();
    expect(sendAlert).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'health_alert_raised',
      expect.objectContaining({ key: 'RESTART_LOOP' }),
    );
  });
});
