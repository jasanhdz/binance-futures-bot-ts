import { describe, expect, it } from 'vitest';
import {
  evaluateReadiness,
  healthFromDiagnostics,
  type HealthInputs,
  type ReadinessThresholds,
} from './HealthChecks';

const NOW = 1_700_000_000_000;
const GB = 1_073_741_824;

const thresholds: ReadinessThresholds = {
  clockMaxOffsetMs: 1_000,
  clockSyncMaxAgeMs: 600_000,
  diskMinFreeBytes: GB,
};

function healthy(overrides: Partial<HealthInputs> = {}): HealthInputs {
  return {
    nowMs: NOW,
    runtime: { status: 'RUNNING', startedAtMs: NOW - 600_000 },
    clock: { offsetMs: 12, lastSyncAtMs: NOW - 30_000, syncs: 4 },
    storage: [
      { label: 'data', path: '/data', writable: true, freeBytes: 10 * GB },
      { label: 'logs', path: '/logs', writable: true, freeBytes: 10 * GB },
    ],
    ...overrides,
  };
}

function failing(inputs: HealthInputs) {
  return evaluateReadiness(inputs, thresholds)
    .checks.filter((check) => !check.ok)
    .map((check) => `${check.name}:${check.reason}`);
}

describe('evaluateReadiness', () => {
  it('is ready when every check passes', () => {
    const report = evaluateReadiness(healthy(), thresholds);
    expect(report.ready).toBe(true);
    expect(report.checks.map((check) => check.name)).toEqual([
      'runtime',
      'clock',
      'storage:data',
      'storage:logs',
    ]);
  });

  it('is not ready during startup or after a failure', () => {
    const starting = healthy({ runtime: { status: 'STARTING', startedAtMs: NOW - 1_000 } });
    expect(failing(starting)).toEqual(['runtime:RUNTIME_STARTING']);
    const failed = healthy({ runtime: { status: 'FAILED', startedAtMs: NOW - 1_000 } });
    expect(failing(failed)).toEqual(['runtime:RUNTIME_FAILED']);
  });

  it.each([
    [{ offsetMs: 0, syncs: 0 }, 'clock:CLOCK_NOT_SYNCED'],
    [{ offsetMs: 0, syncs: 3, lastSyncAtMs: NOW - 700_000 }, 'clock:CLOCK_SYNC_STALE'],
    [{ offsetMs: -1_500, syncs: 3, lastSyncAtMs: NOW - 1_000 }, 'clock:CLOCK_OFFSET_TOO_LARGE'],
  ])('flags clock problem %j', (clock, expected) => {
    expect(failing(healthy({ clock }))).toEqual([expected]);
  });

  it('treats an exchange without a server clock as not applicable', () => {
    const report = evaluateReadiness(healthy({ clock: undefined }), thresholds);
    expect(report.ready).toBe(true);
    expect(report.checks.find((check) => check.name === 'clock')).toMatchObject({
      ok: true,
      reason: 'NOT_AVAILABLE',
    });
  });

  it('flags unwritable storage and low disk space', () => {
    const inputs = healthy({
      storage: [
        { label: 'data', path: '/data', writable: false, error: 'EACCES' },
        { label: 'logs', path: '/logs', writable: true, freeBytes: GB / 2 },
      ],
    });
    expect(failing(inputs)).toEqual(['storage:data:NOT_WRITABLE', 'storage:logs:LOW_DISK_SPACE']);
  });
});

describe('healthFromDiagnostics', () => {
  it('reads the runtime progress from the diagnostics document', () => {
    expect(
      healthFromDiagnostics({ runtimeProgress: { status: 'RUNNING', startedAtMs: 10 } }),
    ).toEqual({ runtime: { status: 'RUNNING', startedAtMs: 10 }, portfolios: [] });
  });

  it('survives a malformed document', () => {
    expect(healthFromDiagnostics({ runtimeProgress: 'x', portfolioStrategies: 3 })).toEqual({
      runtime: { status: 'UNKNOWN', startedAtMs: 0 },
      portfolios: [],
    });
  });
});

describe('daily portfolio strategies', () => {
  it('reports portfolio strategies as informational checks parsed from diagnostics', () => {
    const { portfolios } = healthFromDiagnostics({
      portfolioStrategies: {
        'trend-ensemble': {
          disabledReason: null,
          lastRun: { atMs: NOW - 3_600_000, status: 'PROCESSED' },
          lastProcessedDay: '2023-11-13',
        },
        broken: { disabledReason: 'STATE_UNREADABLE', lastRun: null, lastProcessedDay: null },
      },
    });
    expect(portfolios).toEqual([
      {
        name: 'trend-ensemble',
        lastRunAtMs: NOW - 3_600_000,
        lastRunStatus: 'PROCESSED',
        lastProcessedDayMs: Date.UTC(2023, 10, 13),
      },
      { name: 'broken', disabledReason: 'STATE_UNREADABLE' },
    ]);
    const report = evaluateReadiness(healthy({ portfolios }), thresholds);
    expect(report.ready).toBe(true);
    expect(report.checks.filter((check) => check.name.startsWith('strategy:'))).toEqual([
      {
        name: 'strategy:trend-ensemble',
        ok: true,
        detail: {
          disabledReason: null,
          lastRunStatus: 'PROCESSED',
          lastRunAgeMs: 3_600_000,
          lastProcessedDay: '2023-11-13',
        },
      },
      {
        name: 'strategy:broken',
        ok: true,
        reason: 'DISABLED',
        detail: {
          disabledReason: 'STATE_UNREADABLE',
          lastRunStatus: null,
          lastRunAgeMs: null,
          lastProcessedDay: null,
        },
      },
    ]);
  });
});
