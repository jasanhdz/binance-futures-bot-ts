import { describe, expect, it, vi } from 'vitest';
import {
  AlertMonitor,
  evaluateAlertConditions,
  type AlertMonitorDeps,
  type AlertThresholds,
} from './AlertMonitor';
import type { HealthInputs } from './HealthChecks';

const MINUTE = 60_000;
const GB = 1_073_741_824;
const T0 = 1_700_000_000_000;

const thresholds: AlertThresholds = {
  marketDataStaleMs: 5 * MINUTE,
  wsDisconnectedMs: 5 * MINUTE,
  loopStalledMs: MINUTE,
  clockMaxOffsetMs: 1_000,
  clockSyncMaxAgeMs: 10 * MINUTE,
  diskMinFreeBytes: GB,
  diskMaxUsedFraction: 0.9,
  restartMaxBoots: 5,
  restartWindowMs: 30 * MINUTE,
};

/** Mutable world read by the fake probe; `now` is the fake clock. */
function world() {
  const state = {
    now: T0,
    btcAgeMs: 100 as number | undefined,
    btcOpen: true,
    lastTickAtMs: T0,
    /** Undefined = a healthy clock synced just now. */
    clock: undefined as { offsetMs: number; syncs: number; lastSyncAtMs: number } | undefined,
    freeBytes: 50 * GB,
    boots: 1,
    dirBytes: 0,
  };
  const collect = async (): Promise<HealthInputs> => ({
    nowMs: state.now,
    runtime: {
      status: 'RUNNING',
      startedAtMs: T0 - MINUTE,
      loopStartedAtMs: T0,
      lastLoopTickAtMs: state.lastTickAtMs,
    },
    marketData: {
      initialized: true,
      symbols: [
        {
          symbol: 'BTCUSDT',
          subscribed: true,
          streamsOpen: state.btcOpen,
          ...(state.btcAgeMs === undefined ? {} : { dataAgeMs: state.btcAgeMs }),
        },
      ],
    },
    clock: state.clock ?? { offsetMs: 10, syncs: 1, lastSyncAtMs: state.now },
    storage: [
      {
        label: 'journals',
        path: '/data/runtime',
        writable: true,
        freeBytes: state.freeBytes,
        totalBytes: 100 * GB,
      },
    ],
  });
  return { state, collect };
}

function monitor(overrides: Partial<AlertMonitorDeps> = {}) {
  const { state, collect } = world();
  const logger = { info: vi.fn(), warn: vi.fn() };
  const send = vi.fn(async (_text: string) => undefined);
  const directorySize = vi.fn(async () => state.dirBytes);
  const alerts = new AlertMonitor({
    collect,
    thresholds,
    directories: [{ label: 'data_dir', path: '/data', maxBytes: 10 * GB }],
    directorySize,
    directorySizeIntervalMs: 10 * MINUTE,
    recentBoots: () => state.boots,
    checkIntervalMs: MINUTE,
    repeatAfterMs: 60 * MINUTE,
    notifyRecovery: true,
    logger,
    send,
    now: () => state.now,
    ...overrides,
  });
  return { state, alerts, logger, send, directorySize };
}

const keys = (conditions: { key: string }[]) => conditions.map((condition) => condition.key);

describe('AlertMonitor', () => {
  it('stays quiet while everything is healthy', async () => {
    const { alerts, send, logger } = monitor();
    expect(await alerts.check()).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('raises once, deduplicates, repeats after the window and reports recovery', async () => {
    const { state, alerts, send, logger } = monitor();
    state.btcAgeMs = 6 * MINUTE;

    expect(keys(await alerts.check())).toEqual(['MARKET_DATA_STALE:BTCUSDT']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toContain('🚨 ALERTA MARKET_DATA_STALE:BTCUSDT');
    expect(logger.warn).toHaveBeenCalledWith(
      'health_alert_raised',
      expect.objectContaining({ key: 'MARKET_DATA_STALE:BTCUSDT' }),
    );

    // Still active one check later: deduplicated.
    state.now += MINUTE;
    state.btcAgeMs = 7 * MINUTE;
    await alerts.check();
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts.activeAlerts()).toEqual([
      expect.objectContaining({ key: 'MARKET_DATA_STALE:BTCUSDT', sinceMs: T0 }),
    ]);

    // Past repeat_after_ms: re-sent once.
    state.now = T0 + 60 * MINUTE;
    state.lastTickAtMs = state.now;
    await alerts.check();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toContain('SIGUE ACTIVA MARKET_DATA_STALE:BTCUSDT');

    // Data flows again: resolved.
    state.now += MINUTE;
    state.lastTickAtMs = state.now;
    state.btcAgeMs = 50;
    expect(await alerts.check()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0]).toContain('✅ RESUELTA MARKET_DATA_STALE:BTCUSDT');
    expect(logger.info).toHaveBeenCalledWith(
      'health_alert_resolved',
      expect.objectContaining({ key: 'MARKET_DATA_STALE:BTCUSDT' }),
    );
    expect(alerts.activeAlerts()).toEqual([]);
  });

  it('alerts a WebSocket only after it stays closed longer than the threshold', async () => {
    const { state, alerts } = monitor();
    state.btcOpen = false;
    expect(await alerts.check()).toEqual([]);
    state.now += 4 * MINUTE;
    state.lastTickAtMs = state.now;
    expect(await alerts.check()).toEqual([]);
    state.now += 2 * MINUTE;
    state.lastTickAtMs = state.now;
    expect(keys(await alerts.check())).toEqual(['WS_DISCONNECTED:BTCUSDT']);
    // Reopened: the timer restarts from zero.
    state.btcOpen = true;
    state.now += MINUTE;
    state.lastTickAtMs = state.now;
    expect(await alerts.check()).toEqual([]);
    state.btcOpen = false;
    state.now += MINUTE;
    state.lastTickAtMs = state.now;
    expect(await alerts.check()).toEqual([]);
  });

  it('detects a stalled loop, clock drift, low disk, a large directory and a restart loop', async () => {
    const { state, alerts, send } = monitor();
    state.now += 2 * MINUTE;
    state.btcAgeMs = 100;
    state.clock = { offsetMs: 2_500, syncs: 3, lastSyncAtMs: state.now };
    state.freeBytes = 0.5 * GB;
    state.dirBytes = 11 * GB;
    state.boots = 6;

    expect(keys(await alerts.check())).toEqual([
      'LOOP_STALLED',
      'CLOCK_OFFSET_TOO_LARGE',
      'DISK_FREE_LOW:journals',
      'DISK_USAGE_HIGH:journals',
      'DIRECTORY_SIZE_HIGH:data_dir',
      'RESTART_LOOP',
    ]);
    // One Telegram message per evaluation, not one per alert.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].match(/🚨 ALERT/g)).toHaveLength(6);
  });

  it('walks directory sizes at most once per interval', async () => {
    const { state, alerts, directorySize } = monitor();
    await alerts.check();
    state.now += MINUTE;
    state.lastTickAtMs = state.now;
    await alerts.check();
    expect(directorySize).toHaveBeenCalledTimes(1);
    state.now += 10 * MINUTE;
    state.lastTickAtMs = state.now;
    await alerts.check();
    expect(directorySize).toHaveBeenCalledTimes(2);
  });

  it('only logs when Telegram delivery is off, and survives delivery and probe failures', async () => {
    const quiet = monitor({ send: undefined });
    quiet.state.boots = 9;
    expect(keys(await quiet.alerts.check())).toEqual(['RESTART_LOOP']);
    expect(quiet.logger.warn).toHaveBeenCalledWith(
      'health_alert_raised',
      expect.objectContaining({ key: 'RESTART_LOOP' }),
    );

    const failingSend = monitor({ send: vi.fn(async () => Promise.reject(new Error('down'))) });
    failingSend.state.boots = 9;
    await failingSend.alerts.check();
    expect(failingSend.logger.warn).toHaveBeenCalledWith('health_alert_send_failed', {
      error: 'Error: down',
    });

    const broken = monitor({ collect: async () => Promise.reject(new Error('probe')) });
    expect(await broken.alerts.check()).toEqual([]);
    expect(broken.logger.warn).toHaveBeenCalledWith('health_alert_check_failed', {
      error: 'Error: probe',
    });
  });

  it('runs on its own timer and stops cleanly', async () => {
    let tick: (() => void) | undefined;
    const clear = vi.fn();
    const { state, alerts, send } = monitor({
      setInterval: (fn) => {
        tick = fn;
        return { unref: () => undefined };
      },
      clearInterval: clear,
    });
    state.boots = 9;
    alerts.start();
    await alerts.check();
    expect(send).toHaveBeenCalledTimes(1);
    tick?.();
    alerts.stop();
    expect(clear).toHaveBeenCalledTimes(1);
  });
});

describe('evaluateAlertConditions', () => {
  it('gives the first clock sync and the first market data a grace period', () => {
    const inputs: HealthInputs = {
      nowMs: T0 + MINUTE,
      runtime: { status: 'RUNNING', startedAtMs: T0, loopStartedAtMs: T0, lastLoopTickAtMs: T0 },
      marketData: {
        initialized: true,
        symbols: [{ symbol: 'BTCUSDT', subscribed: true, streamsOpen: true }],
      },
      clock: { offsetMs: 0, syncs: 0 },
      storage: [],
    };
    const context = { disconnectedSinceMs: new Map(), directorySizes: [], recentBoots: 1 };
    expect(evaluateAlertConditions(inputs, context, thresholds)).toEqual([]);
    const later = {
      ...inputs,
      nowMs: T0 + 11 * MINUTE,
      runtime: { ...inputs.runtime, lastLoopTickAtMs: T0 + 11 * MINUTE },
    };
    expect(keys(evaluateAlertConditions(later, context, thresholds))).toEqual([
      'MARKET_DATA_STALE:BTCUSDT',
      'CLOCK_NOT_SYNCED',
    ]);
  });

  it('does not alert on market data or the loop before the runtime is running', () => {
    const inputs: HealthInputs = {
      nowMs: T0 + 60 * MINUTE,
      runtime: { status: 'STARTING', startedAtMs: T0 },
      marketData: {
        initialized: true,
        symbols: [{ symbol: 'BTCUSDT', subscribed: true, streamsOpen: true }],
      },
      storage: [{ label: 'logs', path: '/logs', writable: false, error: 'EROFS' }],
    };
    expect(
      keys(
        evaluateAlertConditions(
          inputs,
          { disconnectedSinceMs: new Map(), directorySizes: [], recentBoots: 1 },
          thresholds,
        ),
      ),
    ).toEqual(['STORAGE_NOT_WRITABLE:logs']);
  });

  it('alerts a disabled or stale daily portfolio strategy, not a fresh one', () => {
    const DAY = 86_400_000;
    const now = Date.UTC(2026, 11, 17, 12);
    const base: HealthInputs = {
      nowMs: now,
      runtime: { status: 'RUNNING', startedAtMs: now - DAY, lastLoopTickAtMs: now },
      marketData: { initialized: true, symbols: [] },
      storage: [],
      portfolios: [
        // Bar of the 15th processed after the 16th close: normal.
        { name: 'fresh', lastProcessedDayMs: Date.UTC(2026, 11, 15), lastRunStatus: 'UP_TO_DATE' },
        { name: 'stale', lastProcessedDayMs: Date.UTC(2026, 11, 13), lastRunStatus: 'NOT_READY' },
        { name: 'broken', disabledReason: 'STATE_UNREADABLE' },
        { name: 'first-boot' },
      ],
    };
    const context = { disconnectedSinceMs: new Map(), directorySizes: [], recentBoots: 1 };
    expect(keys(evaluateAlertConditions(base, context, thresholds))).toEqual([
      'PORTFOLIO_STALE:stale',
      'PORTFOLIO_DISABLED:broken',
    ]);
  });
});
