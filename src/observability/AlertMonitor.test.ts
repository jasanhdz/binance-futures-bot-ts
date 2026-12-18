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
    offsetMs: 10,
    /** Undefined = a healthy clock synced just now. */
    clock: undefined as { offsetMs: number; syncs: number; lastSyncAtMs: number } | undefined,
    freeBytes: 50 * GB,
    boots: 1,
    dirBytes: 0,
  };
  const collect = async (): Promise<HealthInputs> => ({
    nowMs: state.now,
    runtime: { status: 'RUNNING', startedAtMs: T0 - MINUTE },
    clock: state.clock ?? { offsetMs: state.offsetMs, syncs: 1, lastSyncAtMs: state.now },
    storage: [
      {
        label: 'data',
        path: '/data',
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
    state.offsetMs = 2_000;

    expect(keys(await alerts.check())).toEqual(['CLOCK_OFFSET_TOO_LARGE']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toContain('🚨 ALERTA CLOCK_OFFSET_TOO_LARGE');
    expect(logger.warn).toHaveBeenCalledWith(
      'health_alert_raised',
      expect.objectContaining({ key: 'CLOCK_OFFSET_TOO_LARGE' }),
    );

    // Still active one check later: deduplicated.
    state.now += MINUTE;
    state.offsetMs = 2_100;
    await alerts.check();
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts.activeAlerts()).toEqual([
      expect.objectContaining({ key: 'CLOCK_OFFSET_TOO_LARGE', sinceMs: T0 }),
    ]);

    // Past repeat_after_ms: re-sent once.
    state.now = T0 + 60 * MINUTE;
    await alerts.check();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toContain('SIGUE ACTIVA CLOCK_OFFSET_TOO_LARGE');

    // The offset is back to normal: resolved.
    state.now += MINUTE;
    state.offsetMs = 20;
    expect(await alerts.check()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0]).toContain('✅ RESUELTA CLOCK_OFFSET_TOO_LARGE');
    expect(logger.info).toHaveBeenCalledWith(
      'health_alert_resolved',
      expect.objectContaining({ key: 'CLOCK_OFFSET_TOO_LARGE' }),
    );
    expect(alerts.activeAlerts()).toEqual([]);
  });

  it('detects clock drift, low disk, a large directory and a restart loop', async () => {
    const { state, alerts, send } = monitor();
    state.now += 2 * MINUTE;
    state.clock = { offsetMs: 2_500, syncs: 3, lastSyncAtMs: state.now };
    state.freeBytes = 0.5 * GB;
    state.dirBytes = 11 * GB;
    state.boots = 6;

    expect(keys(await alerts.check())).toEqual([
      'CLOCK_OFFSET_TOO_LARGE',
      'DISK_FREE_LOW:data',
      'DISK_USAGE_HIGH:data',
      'DIRECTORY_SIZE_HIGH:data_dir',
      'RESTART_LOOP',
    ]);
    // One Telegram message per evaluation, not one per alert.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].match(/🚨 ALERT/g)).toHaveLength(5);
  });

  it('walks directory sizes at most once per interval', async () => {
    const { state, alerts, directorySize } = monitor();
    await alerts.check();
    state.now += MINUTE;
    await alerts.check();
    expect(directorySize).toHaveBeenCalledTimes(1);
    state.now += 10 * MINUTE;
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
  it('gives the first clock sync a grace period', () => {
    const inputs: HealthInputs = {
      nowMs: T0 + MINUTE,
      runtime: { status: 'RUNNING', startedAtMs: T0 },
      clock: { offsetMs: 0, syncs: 0 },
      storage: [],
    };
    const context = { directorySizes: [], recentBoots: 1 };
    expect(evaluateAlertConditions(inputs, context, thresholds)).toEqual([]);
    const later = { ...inputs, nowMs: T0 + 11 * MINUTE };
    expect(keys(evaluateAlertConditions(later, context, thresholds))).toEqual(['CLOCK_NOT_SYNCED']);
  });

  it('still alerts storage problems while the runtime is starting', () => {
    const inputs: HealthInputs = {
      nowMs: T0 + 60 * MINUTE,
      runtime: { status: 'STARTING', startedAtMs: T0 },
      storage: [{ label: 'logs', path: '/logs', writable: false, error: 'EROFS' }],
    };
    expect(
      keys(evaluateAlertConditions(inputs, { directorySizes: [], recentBoots: 1 }, thresholds)),
    ).toEqual(['STORAGE_NOT_WRITABLE:logs']);
  });

  it('alerts a disabled or stale daily portfolio strategy, not a fresh one', () => {
    const DAY = 86_400_000;
    const now = Date.UTC(2026, 11, 17, 12);
    const base: HealthInputs = {
      nowMs: now,
      runtime: { status: 'RUNNING', startedAtMs: now - DAY },
      storage: [],
      portfolios: [
        // Bar of the 15th processed after the 16th close: normal.
        { name: 'fresh', lastProcessedDayMs: Date.UTC(2026, 11, 15), lastRunStatus: 'UP_TO_DATE' },
        { name: 'stale', lastProcessedDayMs: Date.UTC(2026, 11, 13), lastRunStatus: 'NOT_READY' },
        { name: 'broken', disabledReason: 'STATE_UNREADABLE' },
        { name: 'first-boot' },
      ],
    };
    const context = { directorySizes: [], recentBoots: 1 };
    expect(keys(evaluateAlertConditions(base, context, thresholds))).toEqual([
      'PORTFOLIO_STALE:stale',
      'PORTFOLIO_DISABLED:broken',
    ]);
  });
});
