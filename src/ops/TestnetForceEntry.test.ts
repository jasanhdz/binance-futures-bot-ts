import { describe, expect, it, vi } from 'vitest';
import type { BotState } from '../shared/types';
import type { StateStore } from '../persistence/StateStore';
import type { MicroBurstLiveEntryRequest } from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import { defaultMicroBurstConfig } from '../strategies/micro-burst/domain/MicroBurstTypes';
import { validateMicroBurstInputFreshness } from '../strategies/micro-burst/domain/MicroBurstInputFreshness';
import { validateMicroBurstEntryMarket } from '../strategies/micro-burst/domain/MicroBurstEntryMarketGuard';
import { createMicroBurstExecutionIntent } from '../strategies/micro-burst/domain/MicroBurstExecutionIntentFactory';
import { testConfig } from '../testing/testConfig';
import { KeyedMutex } from '../shared/KeyedMutex';
import {
  forcedEntryGeometry,
  forcedMinTargetBps,
  forcedStopBounds,
  runForcedEntry,
  type ForcedEntryRuntime,
} from './TestnetForceEntry';
import {
  FORCE_ENTRY_HELP,
  assertForceEntryAllowed,
  parseForceEntryArgs,
  startRuntimeWithLoop,
} from './TestnetForceEntryCli';

const config = defaultMicroBurstConfig();
const NOW = 1_800_000_000_000;

const book = (observedAtMs = NOW - 100) => ({
  status: 'HEALTHY' as const,
  observedAtMs,
  bidDepth: [
    { price: 99.99, qty: 1_000 },
    { price: 99.98, qty: 1_000 },
  ],
  askDepth: [
    { price: 100, qty: 1_000 },
    { price: 100.01, qty: 1_000 },
  ],
});

function memoryStore(): StateStore {
  let state = { mode: 'IDLE' } as BotState;
  return {
    get: () => state,
    set: (patch) => (state = { ...state, ...patch }),
    reset: () => (state = { mode: 'IDLE' } as BotState),
  };
}

function harness(
  opts: {
    open?: (request: MicroBurstLiveEntryRequest, store: StateStore) => Promise<boolean>;
    closeFlattens?: boolean;
    inputs?: ReturnType<ForcedEntryRuntime['strategyRuntime']['readMicroBurstInputWatermarks']>;
  } = {},
) {
  let now = NOW;
  const store = memoryStore();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const requests: MicroBurstLiveEntryRequest[] = [];
  const release = vi.fn();
  const runtime = {
    exchange: {
      getServerTime: vi.fn(async () => now + 1_000), // exchange clock 1 s ahead
      getCandles: vi.fn(async () => [
        { closeTime: now - 30_000 },
        { closeTime: now + 30_000 }, // still forming
      ]),
    },
    strategyRuntime: {
      readMicroBurstInputWatermarks: vi.fn(() =>
        'inputs' in opts
          ? opts.inputs
          : { book: book(now - 100), flowEventAtMs: now - 500, btcEventAtMs: now - 2_000 },
      ),
    },
    entries: {
      open: vi.fn(async (request: MicroBurstLiveEntryRequest) => {
        requests.push(request);
        if (opts.open) return opts.open(request, store);
        store.set({ mode: 'LONG_RIDE', lastTradeId: 'trade-1', lastSide: 'LONG' });
        return true;
      }),
    },
    states: { forSymbol: () => store },
    locks: { tryAcquire: vi.fn(() => release), acquire: vi.fn(async () => release) },
    closeCoordinator: {
      closeManaged: vi.fn(async () => {
        if (opts.closeFlattens !== false) store.set({ mode: 'IDLE' });
        return opts.closeFlattens !== false;
      }),
    },
    protection: {},
    loop: { requestSupervision: vi.fn(() => true) },
    logger,
  } as unknown as ForcedEntryRuntime;
  const clock = {
    now: () => now,
    sleep: vi.fn(async (ms: number) => {
      now += Math.max(1, ms);
    }),
  };
  return { runtime, clock, store, requests, release, logger, advance: (ms: number) => (now += ms) };
}

describe('forced entry CLI runtime start (testnet 2026-12, F1)', () => {
  it('returns after initialization while the supervision loop keeps running', async () => {
    let stopLoop!: () => void;
    const calls: boolean[] = [];
    const runtime = {
      start: vi.fn(async (startLoop = true) => {
        calls.push(startLoop);
        // BotRuntime.start(true) only resolves when the loop stops.
        if (startLoop) await new Promise<void>((resolve) => (stopLoop = resolve));
      }),
    };
    const { loop } = await startRuntimeWithLoop(runtime, vi.fn());
    expect(calls).toEqual([false, true]);
    let ended = false;
    void loop.then(() => (ended = true));
    await Promise.resolve();
    expect(ended).toBe(false);
    stopLoop();
    await loop;
    expect(ended).toBe(true);
  });

  it('reports a loop failure instead of rejecting the forced entry', async () => {
    const onError = vi.fn();
    const runtime = {
      start: vi.fn(async (startLoop = true) => {
        if (startLoop) throw new Error('loop crashed');
      }),
    };
    const { loop } = await startRuntimeWithLoop(runtime, onError);
    await loop;
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'loop crashed' }));
  });
});

describe('forced entry geometry', () => {
  it('derives the accepted stop range and minimum target from the entry guard config', () => {
    expect(forcedStopBounds(config)).toEqual({ min: 25, max: 65 });
    // stop 30 bps + 5 bps adverse drift + 14 bps round-trip cost needs
    // 1.5 * (35 + 14) + 14 = 87.5 bps net, plus the 5 bps the drift takes from the room.
    expect(forcedMinTargetBps(30, config)).toBe(93);
  });

  it('places stop/target around the top of book and raises a too-small target', () => {
    const long = forcedEntryGeometry('LONG', book(), 30, 45, config);
    expect(long).toMatchObject({ entryPrice: 100, targetBps: 93, targetRaised: true });
    expect(long.stopPrice).toBeCloseTo(99.7, 10);
    expect(long.targetPrice).toBeCloseTo(100.93, 10);
    const short = forcedEntryGeometry('SHORT', book(), 40, 200, config);
    expect(short).toMatchObject({ entryPrice: 99.99, targetBps: 200, targetRaised: false });
    expect(short.stopPrice).toBeGreaterThan(99.99);
    expect(short.targetPrice).toBeLessThan(99.99);
  });

  it('refuses a stop distance the guard would reject', () => {
    expect(() => forcedEntryGeometry('LONG', book(), 10, undefined, config)).toThrow(
      /--stop-bps 10 is outside \[25, 65\]/,
    );
    expect(() => forcedEntryGeometry('LONG', book(), 80, undefined, config)).toThrow(/outside/);
  });

  it('builds a request that passes the real micro-burst entry market guard', async () => {
    const h = harness();
    await runForcedEntry(
      h.runtime,
      { symbol: 'BTCUSDT', side: 'LONG', stopBps: 30, holdMs: 1_000 },
      config,
      h.clock,
    );
    const request = h.requests[0];
    const freshness = request.diagnostics.inputFreshness;
    expect(validateMicroBurstInputFreshness(freshness, request.requestedAt, config)).toBe(
      undefined,
    );
    const intent = createMicroBurstExecutionIntent({
      identity: {
        strategyId: 'MICRO_BURST',
        strategyVersion: 'MICRO',
        codeCommitSha: 'a'.repeat(40),
      } as never,
      symbol: request.symbol,
      signalSnapshotAtMs: Number(request.diagnostics.signalSnapshotAtMs),
      inputFreshness: freshness,
      side: request.side,
      leverage: 3,
      positionFraction: request.positionFraction,
      stopInvalidationPrice: request.structuralStopPrice,
      targetPrice: request.destinationPrice,
      requestedAt: request.requestedAt,
      tradeId: 't',
      signalId: request.signalId,
    });
    expect(
      validateMicroBurstEntryMarket(intent, 0.5, book(), request.requestedAt + 50, config, true),
    ).toBeUndefined();
    // The price moved 5 bps against the entry before the guard ran: still accepted (F10).
    const moved = {
      ...book(),
      bidDepth: [{ price: 100.04, qty: 1_000 }],
      askDepth: [{ price: 100.05, qty: 1_000 }],
    };
    expect(
      validateMicroBurstEntryMarket(intent, 0.5, moved, request.requestedAt + 50, config, true),
    ).toBeUndefined();
  });
});

describe('runForcedEntry', () => {
  it('opens through the entry path, holds, then closes via the durable close coordinator', async () => {
    const h = harness();
    const outcome = await runForcedEntry(
      h.runtime,
      { symbol: 'BTCUSDT', side: 'LONG', stopBps: 30, targetBps: 100, holdMs: 60_000 },
      config,
      h.clock,
    );
    expect(outcome).toMatchObject({ status: 'CLOSED_AFTER_HOLD', tradeId: 'trade-1' });
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({
      symbol: 'BTCUSDT',
      side: 'LONG',
      strategyVersion: 'MICRO',
      // Canonical episode id: the durable entry journal rejects anything else (F2).
      diagnostics: {
        testnetForcedEntry: true,
        episodeId: expect.stringMatching(/^MB-EP-[a-f0-9]{24}$/),
      },
    });
    expect(h.runtime.closeCoordinator.closeManaged).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.runtime.loop.requestSupervision).toHaveBeenCalledWith('BTCUSDT');
    expect(h.clock.now() - NOW).toBeGreaterThanOrEqual(60_000);
    expect(h.logger.warn).toHaveBeenCalledWith(
      'testnet_force_entry_submitted',
      expect.objectContaining({ stopBps: 30, targetBps: 100, holdMs: 60_000 }),
    );
  });

  it('reports a position closed by the stop/exit policy before the hold time', async () => {
    const h = harness();
    const sleep = h.clock.sleep;
    h.clock.sleep = vi.fn(async (ms: number) => {
      await sleep(ms);
      if (h.clock.now() - NOW > 5_000) h.store.set({ mode: 'IDLE' });
    });
    const outcome = await runForcedEntry(
      h.runtime,
      { symbol: 'BTCUSDT', side: 'LONG', stopBps: 25, holdMs: 60_000 },
      config,
      h.clock,
    );
    expect(outcome.status).toBe('CLOSED_BEFORE_HOLD');
    expect(h.runtime.closeCoordinator.closeManaged).not.toHaveBeenCalled();
  });

  it('leaves the protected position open when the operator interrupts the hold', async () => {
    const h = harness();
    let stop = false;
    const sleep = h.clock.sleep;
    const clock = {
      ...h.clock,
      sleep: vi.fn(async (ms: number) => {
        await sleep(ms);
        if (h.clock.now() - NOW > 10_000) stop = true;
      }),
      aborted: () => stop,
    };
    const outcome = await runForcedEntry(
      h.runtime,
      { symbol: 'BTCUSDT', side: 'LONG', stopBps: 30, holdMs: 600_000 },
      config,
      clock,
    );
    expect(outcome).toMatchObject({ status: 'LEFT_OPEN', tradeId: 'trade-1' });
    expect(h.store.get().mode).toBe('LONG_RIDE');
    expect(h.runtime.closeCoordinator.closeManaged).not.toHaveBeenCalled();
  });

  it('reports a refused entry without closing anything', async () => {
    const h = harness({ open: async () => false });
    const outcome = await runForcedEntry(
      h.runtime,
      { symbol: 'BTCUSDT', side: 'SHORT', stopBps: 30, holdMs: 60_000 },
      config,
      h.clock,
    );
    expect(outcome.status).toBe('NOT_OPENED');
    expect(h.runtime.closeCoordinator.closeManaged).not.toHaveBeenCalled();
  });

  it('waits for the real path to close a position whose protection failed', async () => {
    let supervised = 0;
    const h = harness({
      open: async (_request, store) => {
        store.set({ mode: 'LONG_RIDE', lastTradeId: 'trade-2' });
        return false;
      },
    });
    (h.runtime.loop.requestSupervision as ReturnType<typeof vi.fn>).mockImplementation(() => {
      if (++supervised === 2) h.store.set({ mode: 'IDLE' });
      return true;
    });
    const outcome = await runForcedEntry(
      h.runtime,
      { symbol: 'BTCUSDT', side: 'LONG', stopBps: 30, holdMs: 60_000 },
      config,
      h.clock,
    );
    expect(outcome.status).toBe('CLOSED_BEFORE_HOLD');
    expect(h.runtime.closeCoordinator.closeManaged).not.toHaveBeenCalled();
  });

  it('gives up when market inputs never become ready', async () => {
    const h = harness({
      inputs: { book: book(NOW - 100), flowEventAtMs: undefined, btcEventAtMs: NOW },
    });
    const outcome = await runForcedEntry(
      h.runtime,
      { symbol: 'BTCUSDT', side: 'LONG', stopBps: 30, holdMs: 1, readyTimeoutMs: 5_000 },
      config,
      h.clock,
    );
    expect(outcome).toMatchObject({ status: 'INPUTS_NOT_READY' });
    expect(outcome.detail).toMatch(/AGG_TRADE_FLOW_MISSING/);
    expect(h.runtime.entries.open).not.toHaveBeenCalled();
  });

  it('reports a close that is still pending after the timeout', async () => {
    const h = harness({ closeFlattens: false });
    const outcome = await runForcedEntry(
      h.runtime,
      { symbol: 'BTCUSDT', side: 'LONG', stopBps: 30, holdMs: 1_000, closeTimeoutMs: 3_000 },
      config,
      h.clock,
    );
    expect(outcome.status).toBe('CLOSE_PENDING');
  });

  it('gets the symbol lock as soon as a busy supervision releases it (testnet N3)', async () => {
    const h = harness();
    // A supervision that holds the symbol lock almost all the time: it releases it at the
    // end of each cycle and re-takes it on its next timer (a macrotask). Polling with
    // tryAcquire always finds it busy (testnet: hold close 14 s late, then the policy).
    const locks = new KeyedMutex();
    let cycles = 0;
    let stopped = false;
    const cycle = () => {
      if (stopped) return;
      const release = locks.tryAcquire('BTCUSDT');
      cycles += 1;
      setTimeout(() => {
        release?.();
        setTimeout(cycle, 0);
      }, 1);
    };
    cycle();
    const sleep = h.clock.sleep;
    h.clock.sleep = vi.fn(async (ms: number) => {
      await sleep(ms);
      await new Promise((r) => setTimeout(r, 2)); // real time passes: supervision cycles
      // The tool always wakes up while supervision holds the lock.
      while (!locks.isLocked('BTCUSDT')) await new Promise((r) => setImmediate(r));
    });
    (h.runtime as { locks: unknown }).locks = locks;
    try {
      const outcome = await runForcedEntry(
        h.runtime,
        { symbol: 'BTCUSDT', side: 'LONG', stopBps: 30, holdMs: 2_000, closeTimeoutMs: 10_000 },
        config,
        h.clock,
      );
      expect(outcome.status).toBe('CLOSED_AFTER_HOLD');
      expect(h.runtime.closeCoordinator.closeManaged).toHaveBeenCalledTimes(1);
      expect(cycles).toBeGreaterThan(0);
    } finally {
      stopped = true;
    }
  });
});

describe('force-entry CLI guards', () => {
  it('parses the documented flags', () => {
    expect(
      parseForceEntryArgs([
        '--config',
        'config/testnet-live.yaml',
        '--symbol',
        'btcusdt',
        '--side',
        'long',
        '--stop-bps',
        '30',
        '--target-bps=45',
      ]),
    ).toEqual({
      symbol: 'BTCUSDT',
      side: 'LONG',
      stopBps: 30,
      targetBps: 45,
      holdMs: 60_000,
      readyTimeoutMs: 120_000,
    });
    expect(() => parseForceEntryArgs(['--symbol', 'BTCUSDT', '--side', 'UP'])).toThrow(/--side/);
    expect(() => parseForceEntryArgs(['--symbol', 'BTCUSDT', '--side', 'LONG'])).toThrow(
      /--stop-bps is required/,
    );
  });

  it('refuses anything but testnet + live on a universe symbol', () => {
    const live = testConfig({ bot: { environment: 'testnet', mode: 'live' } });
    expect(() => assertForceEntryAllowed(live, 'BTCUSDT')).not.toThrow();
    expect(() =>
      assertForceEntryAllowed(
        testConfig({ bot: { environment: 'mainnet', mode: 'live' } }),
        'BTCUSDT',
      ),
    ).toThrow(/REFUSED: bot.environment is "mainnet"/);
    expect(() =>
      assertForceEntryAllowed(testConfig({ bot: { mode: 'shadow' } }), 'BTCUSDT'),
    ).toThrow(/REFUSED: bot.mode is "shadow"/);
    expect(() => assertForceEntryAllowed(live, 'XRPUSDT')).toThrow(/not in universe/);
  });

  it('documents the flags in --help', () => {
    for (const flag of [
      '--config',
      '--symbol',
      '--side',
      '--stop-bps',
      '--target-bps',
      '--hold-ms',
    ])
      expect(FORCE_ENTRY_HELP).toContain(flag);
    expect(FORCE_ENTRY_HELP).toContain('25-65');
  });
});
