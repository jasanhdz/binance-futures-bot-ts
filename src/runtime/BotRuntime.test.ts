import { describe, expect, it, vi } from 'vitest';
import { BotRuntime, type BotRuntimeDeps } from './BotRuntime';
import { RuntimeTasks } from './RuntimeTasks';
import { DurableEntryCoordinator } from '../execution/DurableEntryCoordinator';
import { InMemoryExecutionJournal } from '../execution/ExecutionJournal';
import { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import { testLogger } from '../testing/runtimeFixtures';
import { createPublicOnlyExchange } from '../exchange/PublicOnlyExchange';

function coordinator(overrides: Record<string, unknown> = {}) {
  return {
    start: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    reconcile: vi.fn(async () => undefined),
    reconcileClosed: vi.fn(async () => undefined),
    blockedReason: vi.fn(() => undefined),
    getTimingHealth: vi.fn(() => ({})),
    ...overrides,
  };
}

function harness(overrides: Partial<Record<keyof BotRuntimeDeps, unknown>> = {}) {
  const tasks = new RuntimeTasks();
  const flush = vi.fn(async () => undefined);
  const state = { get: () => ({ mode: 'IDLE' }), set: vi.fn(), reset: vi.fn(), flush };
  const deps = {
    exchange: {
      getUSDTBalance: vi.fn(async () => 100),
      subscribeToCandles: vi.fn(),
    },
    logger: testLogger(),
    settings: {
      getMicroBurstConfig: () => ({ enabled: true, mode: 'SHADOW', symbols: {} }),
      getMicroBurstProvenance: () => ({
        codeCommitSha: 'b'.repeat(40),
        configHash: 'a'.repeat(64),
      }),
    },
    symbols: ['ETHUSDT'],
    tradingMode: 'MICRO_LIVE',
    coordinators: { entry: coordinator(), stop: coordinator(), close: coordinator() },
    states: new SymbolStateRegistry(state as never),
    tasks,
    loop: {
      run: vi.fn(async () => undefined),
      stop: vi.fn(),
      health: () => ({ running: false, inFlight: [] }),
    },
    settlement: {
      reconcile: vi.fn(async () => undefined),
      blockedReason: () => undefined,
      hasPendingSafety: () => false,
    },
    strategyRuntime: {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      readLiquidityStatus: () => null,
      getMicroBurstReadiness: () => null,
      getMarketDataDiagnostics: () => ({}),
    },
    protection: {},
    recovery: {
      migrateLegacyGlobalStateToFirstLiveSymbol: vi.fn(async () => undefined),
      attachOpenExchangePositionsToSymbolState: vi.fn(async () => undefined),
    },
    riskSession: { restore: vi.fn(async () => undefined), snapshot: () => ({}) },
    heartbeat: vi.fn(),
    reportStartup: vi.fn(async () => undefined),
    sinks: {
      decisions: { drain: vi.fn(async () => undefined) },
      snapshots: { drain: vi.fn(async () => undefined) },
      telemetry: { drain: vi.fn(async () => undefined) },
      telemetryBus: { health: () => ({}) },
      exitObservation: { close: vi.fn(async () => undefined) },
    },
    watchdogIntervalMs: 60_000,
    ...overrides,
  } as unknown as BotRuntimeDeps;
  return { runtime: new BotRuntime(deps), deps, tasks, flush };
}

describe('BotRuntime lifecycle', () => {
  it('keyless shadow boots on the paper account without signed reads or warnings', async () => {
    const signed = vi.fn().mockRejectedValue(new Error('You need to pass an API key and secret'));
    const exchange = createPublicOnlyExchange(
      {
        startClock: vi.fn(async () => undefined),
        getUSDTBalance: signed,
        getUSDTAccountSnapshot: signed,
        subscribeToCandles: vi.fn(),
      },
      { paperEquityUsdt: 750 },
    );
    const { runtime, deps } = harness({ exchange });
    await runtime.start(false);
    expect(signed).not.toHaveBeenCalled();
    expect(deps.reportStartup).toHaveBeenCalledWith(
      expect.objectContaining({
        walletBalance: 750,
        account: expect.objectContaining({ walletBalance: 750, equityTotal: 750 }),
      }),
    );
    expect(deps.logger.warn).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it('starts and stops the retention sweep with the runtime', async () => {
    const retention = { start: vi.fn(), stop: vi.fn(async () => undefined) };
    const { runtime } = harness({ retention });
    await runtime.start(false);
    expect(retention.start).toHaveBeenCalledTimes(1);
    await runtime.stop();
    expect(retention.stop).toHaveBeenCalledTimes(1);
  });

  it('preserves both coordinator close failures after draining state', async () => {
    const events: string[] = [];
    const entryError = new Error('entry close failed');
    const stopError = new Error('stop close failed');
    const { runtime, tasks, flush } = harness({
      coordinators: {
        entry: coordinator({
          close: async () => {
            events.push('entry');
            throw entryError;
          },
        }),
        close: coordinator(),
        stop: coordinator({
          close: () => {
            events.push('stop');
            throw stopError;
          },
        }),
      },
    });
    flush.mockImplementation(async () => {
      events.push('flush');
    });
    const stopping = runtime.stop();
    await expect(stopping).rejects.toMatchObject({ failures: [entryError, stopError] });
    expect(events).toEqual(['flush', 'entry', 'stop']);
    expect(runtime.stop()).toBe(stopping);
    expect(tasks.acceptingEntries).toBe(false);
  });

  it('starts journals once and only one loop when concurrent callers share initialization', async () => {
    const { runtime, deps, tasks } = harness();
    await Promise.all([runtime.start(), runtime.start(), runtime.start(false)]);
    expect(deps.coordinators.stop.start).toHaveBeenCalledTimes(1);
    expect(deps.coordinators.entry.start).toHaveBeenCalledTimes(1);
    expect(deps.loop.run).toHaveBeenCalledTimes(1);
    expect(tasks.acceptingEntries).toBe(true);
    await runtime.stop();
  });

  it('reconciles journals (close, entry, stop) and settlements before admitting entries', async () => {
    const order: string[] = [];
    const { runtime, deps, tasks } = harness();
    const track = (name: string) => () => {
      order.push(name);
      expect(tasks.acceptingEntries).toBe(false);
      return Promise.resolve();
    };
    deps.coordinators.stop.start = vi.fn(track('stop-start')) as never;
    deps.coordinators.close.start = vi.fn(track('close-start')) as never;
    deps.coordinators.close.reconcile = vi.fn(track('close-reconcile')) as never;
    deps.coordinators.entry.start = vi.fn(track('entry-start')) as never;
    deps.coordinators.stop.reconcileClosed = vi.fn(track('stop-reconcile')) as never;
    (deps.settlement as { reconcile: unknown }).reconcile = vi.fn(track('settlement'));
    await runtime.start(false);
    expect(order).toEqual([
      'stop-start',
      'close-start',
      'close-reconcile',
      'entry-start',
      'stop-reconcile',
      'settlement',
    ]);
    expect(tasks.acceptingEntries).toBe(true);
    await runtime.stop();
  });

  it('waits for concurrent startup recovery before stopping producers and closing the journal', async () => {
    let finish!: () => void;
    const recovery = new Promise<void>((resolve) => (finish = resolve));
    const events: string[] = [];
    const { runtime, deps, tasks, flush } = harness({
      coordinators: {
        entry: coordinator({
          start: () => recovery,
          close: async () => {
            events.push('journal-close');
          },
        }),
        stop: coordinator(),
        close: coordinator(),
      },
    });
    flush.mockImplementation(async () => {
      events.push('state-flush');
    });
    (deps.strategyRuntime as { stop: unknown }).stop = async () => {
      events.push('producer-stop');
    };
    const starting = runtime.start(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const stopping = runtime.stop();
    expect(tasks.acceptingEntries).toBe(false);
    expect(events).toEqual([]);
    finish();
    await starting;
    await stopping;
    expect(events).toEqual(['producer-stop', 'state-flush', 'journal-close']);
    expect(deps.exchange.getUSDTBalance).not.toHaveBeenCalled();
    await expect(runtime.start(false)).rejects.toThrow('RUNTIME_STOPPING');
  });

  it('coalesces initialization and prevents queued startup after synchronous stop', async () => {
    const { runtime, deps } = harness();
    const a = runtime.start(false);
    const b = runtime.start(false);
    await runtime.stop();
    await Promise.all([a, b]);
    expect(deps.coordinators.stop.start).not.toHaveBeenCalled();
    expect(deps.coordinators.entry.start).not.toHaveBeenCalled();
    expect(deps.strategyRuntime.stop).toHaveBeenCalledTimes(1);
    expect(deps.coordinators.entry.close).toHaveBeenCalledTimes(1);
  });

  it('awaits the real entry recovery gate before startup can read the exchange', async () => {
    const entry = new DurableEntryCoordinator({
      scope: { account: 'fixture', environment: 'fixture' },
      journal: () => {
        throw new Error('JOURNAL_WRITER_LOCKED');
      },
      lookup: vi.fn(),
      confirmHandoff: async () => false,
    });
    const { runtime, deps, tasks } = harness({
      coordinators: { entry, stop: coordinator(), close: coordinator() },
    });
    await expect(runtime.start(false)).rejects.toThrow('JOURNAL_WRITER_LOCKED');
    expect(tasks.acceptingEntries).toBe(false);
    expect(deps.exchange.getUSDTBalance).not.toHaveBeenCalled();
    await expect(entry.close()).rejects.toThrow('ENTRY_JOURNAL_UNAVAILABLE');
  });

  it('drains in-flight runtime work before flushing state and closing the journal', async () => {
    const journal = new InMemoryExecutionJournal();
    const entry = new DurableEntryCoordinator({
      scope: { account: 'fixture', environment: 'fixture' },
      journal: () => journal,
      lookup: async () => null,
      confirmHandoff: async () => false,
    });
    await entry.start();
    const events: string[] = [];
    const close = journal.close.bind(journal);
    vi.spyOn(journal, 'close').mockImplementation(async () => {
      events.push('journal-close');
      await close();
    });
    const { runtime, tasks, flush, deps } = harness({
      coordinators: { entry, stop: coordinator(), close: coordinator() },
    });
    flush.mockImplementation(async () => {
      events.push('flush');
    });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    const operation = tasks.track(async () => {
      await pending;
      events.push('state-updated');
    });
    const stopping = runtime.stop();
    expect(runtime.stop()).toBe(stopping);
    await Promise.resolve();
    expect(flush).not.toHaveBeenCalled();
    expect(tasks.stopping).toBe(true);
    finish();
    await operation;
    await stopping;
    expect(events).toEqual(['state-updated', 'flush', 'journal-close']);
    expect(tasks.size).toBe(0);
    expect(deps.sinks.decisions.drain).toHaveBeenCalledTimes(1);
    expect(deps.loop.stop).toHaveBeenCalled();
  });
});
