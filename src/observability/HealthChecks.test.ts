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
  marketDataMaxAgeMs: 30_000,
  loopStalledMs: 60_000,
  clockMaxOffsetMs: 1_000,
  clockSyncMaxAgeMs: 600_000,
  diskMinFreeBytes: GB,
};

function healthy(overrides: Partial<HealthInputs> = {}): HealthInputs {
  return {
    nowMs: NOW,
    runtime: {
      status: 'RUNNING',
      startedAtMs: NOW - 600_000,
      loopStartedAtMs: NOW - 500_000,
      lastLoopTickAtMs: NOW - 2_000,
    },
    marketData: {
      initialized: true,
      symbols: [
        { symbol: 'BTCUSDT', subscribed: true, streamsOpen: true, dataAgeMs: 100 },
        { symbol: 'ETHUSDT', subscribed: true, streamsOpen: true, dataAgeMs: 900 },
      ],
    },
    clock: { offsetMs: 12, lastSyncAtMs: NOW - 30_000, syncs: 4 },
    storage: [
      { label: 'journals', path: '/data/runtime', writable: true, freeBytes: 10 * GB },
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
      'loop',
      'market_data:BTCUSDT',
      'market_data:ETHUSDT',
      'websocket',
      'clock',
      'storage:journals',
      'storage:logs',
    ]);
  });

  it('is not ready during startup or after a failure', () => {
    const starting = healthy({
      runtime: { status: 'STARTING', startedAtMs: NOW - 1_000 },
      marketData: { initialized: false, symbols: [] },
    });
    expect(failing(starting)).toEqual([
      'runtime:RUNTIME_STARTING',
      'loop:LOOP_NOT_STARTED',
      'market_data:MARKET_DATA_NOT_INITIALIZED',
    ]);
  });

  it('flags stale or missing market data per symbol and closed WebSockets', () => {
    const inputs = healthy({
      marketData: {
        initialized: true,
        symbols: [
          { symbol: 'BTCUSDT', subscribed: true, streamsOpen: false, dataAgeMs: 45_000 },
          { symbol: 'ETHUSDT', subscribed: true, streamsOpen: true },
          // Not subscribed by any strategy: not monitored.
          { symbol: 'XRPUSDT', subscribed: false, streamsOpen: false },
        ],
      },
    });
    expect(failing(inputs)).toEqual([
      'market_data:BTCUSDT:MARKET_DATA_STALE',
      'market_data:ETHUSDT:NO_MARKET_DATA',
      'websocket:WEBSOCKET_NOT_OPEN',
    ]);
    const websocket = evaluateReadiness(inputs, thresholds).checks.find(
      (check) => check.name === 'websocket',
    );
    expect(websocket?.detail).toEqual({ subscribedSymbols: 2, disconnected: ['BTCUSDT'] });
  });

  it('flags a stalled loop', () => {
    const inputs = healthy({
      runtime: { status: 'RUNNING', startedAtMs: NOW - 900_000, lastLoopTickAtMs: NOW - 61_000 },
    });
    expect(failing(inputs)).toEqual(['loop:LOOP_STALLED']);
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
        { label: 'journals', path: '/data/runtime', writable: false, error: 'EACCES' },
        { label: 'logs', path: '/logs', writable: true, freeBytes: GB / 2 },
      ],
    });
    expect(failing(inputs)).toEqual([
      'storage:journals:NOT_WRITABLE',
      'storage:logs:LOW_DISK_SPACE',
    ]);
  });
});

describe('healthFromDiagnostics', () => {
  it('reads runtime progress and per-symbol freshness from the diagnostics document', () => {
    const result = healthFromDiagnostics(
      {
        status: 'READY',
        runtimeProgress: {
          status: 'RUNNING',
          startedAtMs: 10,
          loopStartedAtMs: 20,
          lastLoopTickAtMs: 30,
        },
        supervision: { lastTickAtMs: 40 },
        symbols: [
          {
            symbol: 'BTCUSDT',
            orderBook: { lastUpdateAgeMs: 250 },
            aggTrades: { lastTradeAgeMs: 4_000 },
            streams: {
              orderBook: { status: 'open', lastMessageAgeMs: 120 },
              aggTrades: { status: 'reconnecting', lastMessageAgeMs: 9_000 },
            },
          },
          {
            symbol: 'ETHUSDT',
            orderBook: {},
            aggTrades: {},
            streams: { orderBook: null, aggTrades: null },
          },
        ],
      },
      ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
    );
    expect(result.runtime).toEqual({
      status: 'RUNNING',
      startedAtMs: 10,
      loopStartedAtMs: 20,
      lastLoopTickAtMs: 40,
    });
    expect(result.marketData).toEqual({
      initialized: true,
      symbols: [
        { symbol: 'BTCUSDT', subscribed: true, streamsOpen: false, dataAgeMs: 120 },
        { symbol: 'ETHUSDT', subscribed: false, streamsOpen: false },
        { symbol: 'SOLUSDT', subscribed: false, streamsOpen: false },
      ],
    });
  });

  it('survives a not-ready or malformed document', () => {
    expect(healthFromDiagnostics({ status: 'NOT_READY', symbols: 'x' }, ['BTCUSDT'])).toEqual({
      runtime: {
        status: 'UNKNOWN',
        startedAtMs: 0,
        loopStartedAtMs: undefined,
        lastLoopTickAtMs: undefined,
      },
      marketData: {
        initialized: false,
        symbols: [{ symbol: 'BTCUSDT', subscribed: false, streamsOpen: false }],
      },
      portfolios: [],
    });
  });
});

describe('micro-burst off and daily portfolio strategies', () => {
  it('does not require market data when micro-burst is off', () => {
    const inputs = healthy({
      microBurstActive: false,
      marketData: { initialized: false, symbols: [] },
    });
    expect(failing(inputs)).toEqual([]);
    expect(failing({ ...inputs, microBurstActive: true })).toEqual([
      'market_data:MARKET_DATA_NOT_INITIALIZED',
    ]);
  });

  it('reports portfolio strategies as informational checks parsed from diagnostics', () => {
    const { portfolios } = healthFromDiagnostics(
      {
        status: 'READY',
        symbols: [],
        portfolioStrategies: {
          'trend-ensemble': {
            disabledReason: null,
            lastRun: { atMs: NOW - 3_600_000, status: 'PROCESSED' },
            lastProcessedDay: '2023-11-13',
          },
          broken: { disabledReason: 'STATE_UNREADABLE', lastRun: null, lastProcessedDay: null },
        },
      },
      [],
    );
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
