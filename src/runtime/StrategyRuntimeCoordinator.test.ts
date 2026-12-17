import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { StrategyRouter } from '../strategies/StrategyRouter';
import type { MicroBurstStrategyContext } from '../strategies/micro-burst/domain/MicroBurstStrategy';
import type { MicroBurstRuntime } from '../strategies/micro-burst/application/MicroBurstRuntime';
import { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';
import { defaultMicroBurstConfig } from '../strategies/micro-burst/domain/MicroBurstTypes';
import { SharedMarketDataRuntime } from '../market-data/SharedMarketDataRuntime';
import { SharedLiquidityState } from '../market-data/SharedLiquidityState';
import type { Exchange } from '../exchange/Exchange';
import { loadConfig } from '../config/loadConfig';
import { REPO_ROOT } from '../config/secrets';
import { microBurstRuntimeConfig } from '../config/views';
import {
  StrategyRuntimeCoordinator,
  type StrategyRuntimeCoordinatorFactories,
} from './StrategyRuntimeCoordinator';

const temporaryDirs: string[] = [];
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface RuntimeHarness {
  coordinator: StrategyRuntimeCoordinator;
  events: string[];
  factories: StrategyRuntimeCoordinatorFactories;
  logger: { debug: Mock; info: Mock; warn: Mock; error: Mock };
  setNow(now: number): void;
}

function runtimeHarness(
  exchange: Exchange = {} as never,
  prospectiveBus?: MicroBurstProspectiveExitEventBus,
  root: string = mkdtempSync(join(tmpdir(), 'strategy-runtime-')),
): RuntimeHarness {
  temporaryDirs.push(root);
  const events: string[] = [];
  let now = 1_700_000_000_000;
  const sharedMarketData = {
    close: vi.fn(() => events.push('shared-market-data:close')),
  } as unknown as SharedMarketDataRuntime;
  const factories: StrategyRuntimeCoordinatorFactories = {
    createMicroBurstRuntime: vi.fn(
      () =>
        ({
          start: vi.fn(),
          stop: vi.fn(),
          getReadiness: vi.fn(() => ({
            ready: true,
            blockers: [],
            cohortId: null,
            strategyVersion: null,
            codeCommitSha: null,
            configHash: null,
            liveExecution: false,
            readyForSoak: false,
            readyForFreeze: false,
            official: false,
            officialAuthority: false,
            liveAuthority: false,
            checks: {},
            warnings: [],
            symbolBlockers: {},
          })),
          getHealth: vi.fn(() => ({})),
          readExecutionBook: vi.fn(),
          readExitMarketSnapshot: vi.fn(),
          validateEntryMarket: vi.fn(),
        }) as unknown as MicroBurstRuntime,
    ),
    createSharedLiquidityState: vi.fn(
      () => ({ start: vi.fn(), close: vi.fn(), read: vi.fn() }) as never,
    ),
    createSharedMarketDataRuntime: vi.fn(() => sharedMarketData),
  };

  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const coordinator = new StrategyRuntimeCoordinator(
    {
      exchange,
      logger,
      clock: { now: () => now },
      dataDir: join(root, 'data'),
      logsDir: join(root, 'logs'),
      microBurstStrategyRouter: new StrategyRouter<MicroBurstStrategyContext>(),
      decisionSink: { append: vi.fn(async () => undefined) },
      marketSnapshotSink: {
        append: vi.fn(async (snapshot) => ({
          snapshotId: snapshot.snapshotId,
          stored: true,
          contentHash: `content-hash:${snapshot.snapshotId}`,
        })),
      },
      microBurstProspectiveExit: prospectiveBus
        ? { source: prospectiveBus, bus: prospectiveBus }
        : undefined,
    },
    factories,
  );

  return { coordinator, events, factories, logger, setNow: (value) => (now = value) };
}

describe('StrategyRuntimeCoordinator', () => {
  it('reports explicit not-ready diagnostics before shared market data exists', () => {
    const { coordinator } = runtimeHarness();

    expect(coordinator.getMarketDataDiagnostics()).toMatchObject({
      status: 'NOT_READY',
      reason: 'SHARED_MARKET_DATA_NOT_INITIALIZED',
      summary: { watchdog: { status: 'NOT_STARTED' } },
    });
  });

  it('feeds shared liquidity from the real synchronized plane and releases one shared stream', async () => {
    const now = 1_700_000_000_000;
    let emit: ((event: any) => void) | undefined;
    const unsubscribe = vi.fn();
    const exchange = {
      getDepthSnapshot: vi.fn(async () => ({
        lastUpdateId: 100,
        bids: Array.from({ length: 20 }, (_, i) => [String(100 - i), '10']),
        asks: Array.from({ length: 20 }, (_, i) => [String(101 + i), '10']),
        receivedAtMs: now,
      })),
      subscribeToDepthDiff: vi.fn((_symbol, _speed, callback) => {
        emit = callback;
        return unsubscribe;
      }),
      getServerTime: vi.fn(async () => now),
      getCandles: vi.fn(),
      subscribeToCandles: vi.fn(),
      subscribeToPartialDepth: vi.fn(),
    };
    const { coordinator, factories } = runtimeHarness(exchange as never);
    vi.mocked(factories.createSharedMarketDataRuntime).mockImplementation(
      (deps) => new SharedMarketDataRuntime(deps),
    );
    vi.mocked(factories.createSharedLiquidityState).mockImplementation(
      (deps) => new SharedLiquidityState(deps),
    );
    try {
      await coordinator.start({
        symbols: ['ETHUSDT'],
        microBurstConfig: { enabled: true, mode: 'LIVE', symbols: { ETHUSDT: { enabled: true } } },
        loadMicroBurstProvenance: () => {
          throw new Error('fixture: no journals');
        },
      });
      emit!({
        U: 100,
        u: 101,
        pu: 99,
        bids: [['100', '10']],
        asks: [],
        E: now,
        T: now,
        receivedAtMs: now,
      });
      await vi.waitFor(() =>
        expect(coordinator.readLiquidityStatus('ETHUSDT', now, 3_000)).toMatchObject({
          status: 'FRESH',
          stress: 0,
        }),
      );
      expect(coordinator.getMarketDataDiagnostics()).toMatchObject({
        status: 'READY',
        version: 'MARKET_DATA_DIAGNOSTICS_V1',
      });
      const shared = vi.mocked(factories.createSharedMarketDataRuntime).mock.results[0].value;
      const consumerLease = shared.orderBookDataPlane.acquire('ETHUSDT');
      expect(exchange.subscribeToDepthDiff).toHaveBeenCalledTimes(1);
      expect(exchange.getDepthSnapshot).toHaveBeenCalledTimes(1);
      consumerLease.release();
      expect(unsubscribe).not.toHaveBeenCalled();
      expect(coordinator.readLiquidityStatus('ETHUSDT', now + 3_001, 3_000)?.status).toBe('STALE');
      expect(exchange.getCandles).not.toHaveBeenCalled();
      expect(exchange.subscribeToCandles).not.toHaveBeenCalled();
      expect(exchange.subscribeToPartialDepth).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
  it('starts shared liquidity only for enabled micro symbols', async () => {
    const { coordinator, factories } = runtimeHarness();
    await coordinator.start({
      symbols: ['ETHUSDT'],
      microBurstConfig: {
        enabled: true,
        mode: 'LIVE',
        symbols: { BTCUSDT: { enabled: true }, SOLUSDT: { enabled: false } },
      },
      loadMicroBurstProvenance: () => {
        throw new Error('fixture: do not start Micro journals');
      },
    });
    const liquidity = vi.mocked(factories.createSharedLiquidityState).mock.results[0].value;
    expect(liquidity.start).toHaveBeenCalledWith(['BTCUSDT']);
    await coordinator.stop();
    expect(liquidity.close).toHaveBeenCalledTimes(1);
  });
  it('does not construct disabled strategy producers or caches', async () => {
    const { coordinator, factories, events } = runtimeHarness();
    await coordinator.start({
      symbols: ['ETHUSDT'],
      microBurstConfig: { enabled: false, mode: 'OFF', symbols: {} },
    });
    expect(events).toEqual([]);
    expect(factories.createSharedLiquidityState).not.toHaveBeenCalled();
    expect(factories.createMicroBurstRuntime).not.toHaveBeenCalled();
    await coordinator.stop();
  });

  it('opens no order-book or aggTrade stream with the committed mainnet config (micro off)', async () => {
    const { config } = loadConfig({ path: join(REPO_ROOT, 'config/mainnet.yaml') });
    const exchange = {
      getDepthSnapshot: vi.fn(),
      subscribeToDepthDiff: vi.fn(() => () => undefined),
      subscribeToAggTrades: vi.fn(() => () => undefined),
      subscribeToKlineCandles: vi.fn(() => () => undefined),
      subscribeToPartialDepth: vi.fn(),
    };
    const { coordinator, factories } = runtimeHarness(exchange as never);
    vi.mocked(factories.createSharedMarketDataRuntime).mockImplementation(
      (deps) => new SharedMarketDataRuntime(deps),
    );
    try {
      await coordinator.start({
        symbols: config.universe.symbols,
        microBurstConfig: microBurstRuntimeConfig(config),
      });
      expect(factories.createMicroBurstRuntime).not.toHaveBeenCalled();
      expect(factories.createSharedLiquidityState).not.toHaveBeenCalled();
      expect(exchange.subscribeToDepthDiff).not.toHaveBeenCalled();
      expect(exchange.getDepthSnapshot).not.toHaveBeenCalled();
      expect(exchange.subscribeToAggTrades).not.toHaveBeenCalled();
      expect(exchange.subscribeToPartialDepth).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });

  it('releases shared market data on shutdown', async () => {
    const { coordinator, events } = runtimeHarness();

    await coordinator.start({
      symbols: ['ETHUSDT', 'BTCUSDT'],
      microBurstConfig: { enabled: false, mode: 'OFF', symbols: {} },
    });
    expect(events).toEqual([]);

    await coordinator.stop();

    expect(events).toEqual(['shared-market-data:close']);
  });

  it('is safe to stop before startup', async () => {
    const { coordinator, events } = runtimeHarness();

    await expect(coordinator.stop()).resolves.toBeUndefined();

    expect(events).toEqual([]);
  });

  it('continues a closed episode from consumed market data without inventing economics', async () => {
    const bus = new MicroBurstProspectiveExitEventBus(true);
    const { coordinator } = runtimeHarness({} as never, bus);
    const identity = {
      entryId: 'closed-entry',
      symbol: 'ETHUSDT',
      side: 'LONG' as const,
      enteredAtMs: 1_000,
      quantity: 2,
      entryPrice: 100,
      strategyVersion: 'MICRO',
      codeCommitSha: 'a'.repeat(40),
      configHash: 'b'.repeat(64),
      currentPolicyVersion: 'MICRO',
      candidatePolicyVersion: 'MICRO_OFFLINE_NO_TIME_CLOSE_V1' as const,
      structuralInvalidationPrice: 98,
      destinationPrice: 104,
      leverage: 20,
    };
    const previous = {
      eventAtMs: 2_000,
      receivedAtMs: 2_001,
      evaluatedAtMs: 2_002,
      context: {
        observedAtMs: 2_000,
        timeInTradeMs: 1_000,
        currentPrice: 101,
        entryPrice: 100,
        peakPrice: 101,
        troughPrice: 99,
        structuralInvalidationPrice: 98,
        destinationPrice: 104,
        currentStopPrice: 98,
        unrealizedRoe: 0.2,
        priceReturn: 0.01,
        leverage: 20,
        momentumDecayFlag: true,
        anomalyExitFlag: true,
        currentBookPressure: null,
        currentBtcContext: null,
        marketEvidence: null,
        executableEconomics: {
          observedAtMs: 2_000,
          exitPrice: 101,
          quantityCovered: true,
          residualCostBps: 14,
          volatilityBps: 4,
        },
      },
      executionAssumptions: {
        roundTripCostBps: 14,
        feeBps: null,
        slippageBps: null,
        source: 'TEST',
      },
      depth: null,
      inputProvenance: {
        btcAvailable: false,
        flowAvailable: false,
        structureAvailable: true,
        quality: {},
      },
    } as any;
    bus.publishExecutedEntry(identity, []);
    bus.publishObservation(identity.entryId, previous);
    bus.publishRealPositionClosed(identity.entryId, 2_100);
    const observations: any[] = [];
    bus.onObservation((_entryId, observation) => observations.push(observation));
    let marketSnapshot: any = {
      currentPrice: 102,
      observedAtMs: 3_000,
      volatilityBps: 4,
      currentBookPressure: null,
      currentBtcContext: null,
      marketEvidence: null,
      book: {
        status: 'HEALTHY',
        observedAtMs: 3_000,
        bidDepth: [{ price: 101.99, qty: 3 }],
        askDepth: [{ price: 102.01, qty: 3 }],
      },
    };
    (coordinator as any).microBurstRuntime = {
      readExitMarketSnapshot: vi.fn(() => marketSnapshot),
    };
    (coordinator as any).prospectiveExitRuntime = {
      getEntry: vi.fn(() => ({ horizonAtMs: 10_000 })),
    };
    (coordinator as any).prospectiveExitConfig = {
      ...defaultMicroBurstConfig(),
      exitEstimatedRoundTripCostBps: 10,
    };

    await (coordinator as any).publishClosedProspectiveObservations();

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      executionAssumptions: {
        roundTripCostBps: 14,
        feeBps: null,
        slippageBps: null,
      },
      depth: { availableQuantity: 3, requiredQuantity: 2, quantityCovered: true },
      context: {
        currentPrice: 102,
        peakPrice: 102,
        troughPrice: 99,
        momentumDecayFlag: true,
        anomalyExitFlag: true,
        executableEconomics: {
          quantityCovered: true,
          residualCostBps: 14,
        },
      },
    });
    expect(observations[0].gap).toBeUndefined();

    marketSnapshot = { ...marketSnapshot, observedAtMs: 4_000, volatilityBps: undefined };
    await (coordinator as any).publishClosedProspectiveObservations();
    marketSnapshot = {
      ...marketSnapshot,
      observedAtMs: 5_000,
      volatilityBps: 4,
      book: {
        status: 'HEALTHY',
        observedAtMs: 5_000,
        bidDepth: [{ price: 104.99, qty: 3 }],
        askDepth: [{ price: 105.01, qty: 3 }],
      },
    };
    await (coordinator as any).publishClosedProspectiveObservations();
    expect(observations[1].gap?.reason).toBe('EXECUTABLE_ECONOMICS_UNAVAILABLE');
    expect(observations[2].context.executableEconomics).toMatchObject({
      costObservedAtMs: 2_000,
      observedAtMs: 5_000,
    });
    expect(observations[2].gap).toBeUndefined();
  });

  it.each(['LONG', 'SHORT'] as const)(
    'runs the productive prospective lifecycle across restart, gap, recovery, expiry, and horizon for %s',
    async (side) => {
      const bus = new MicroBurstProspectiveExitEventBus(true);
      const { coordinator, factories, setNow } = runtimeHarness({} as never, bus);
      const base = 1_700_000_000_000;
      const config = {
        ...defaultMicroBurstConfig(),
        enabled: true,
        mode: 'SHADOW' as const,
        symbols: { ETHUSDT: { enabled: true } },
        prospectiveValidation: { enabled: true },
      };
      const identity = {
        entryId: `lifecycle-${side.toLowerCase()}`,
        symbol: 'ETHUSDT',
        side,
        enteredAtMs: base,
        quantity: 2,
        entryPrice: 100,
        strategyVersion: 'MICRO',
        codeCommitSha: 'a'.repeat(40),
        configHash: 'b'.repeat(64),
        currentPolicyVersion: 'MICRO',
        candidatePolicyVersion: 'MICRO_OFFLINE_NO_TIME_CLOSE_V1' as const,
        structuralInvalidationPrice: side === 'LONG' ? 98 : 102,
        destinationPrice: side === 'LONG' ? 104 : 96,
        leverage: 20,
      };
      const depth = (observedAtMs: number) => ({
        status: 'HEALTHY' as const,
        observedAtMs,
        bidDepth: [{ price: 99.99, qty: 3 }],
        askDepth: [{ price: 100.01, qty: 3 }],
      });
      const observation = (observedAtMs: number) => ({
        eventAtMs: observedAtMs,
        receivedAtMs: observedAtMs,
        evaluatedAtMs: observedAtMs,
        context: {
          observedAtMs,
          timeInTradeMs: observedAtMs - base,
          currentPrice: 100,
          entryPrice: 100,
          peakPrice: 100,
          troughPrice: 100,
          structuralInvalidationPrice: identity.structuralInvalidationPrice,
          destinationPrice: identity.destinationPrice,
          currentStopPrice: identity.structuralInvalidationPrice,
          unrealizedRoe: 0,
          priceReturn: 0,
          leverage: 20,
          momentumDecayFlag: false,
          anomalyExitFlag: false,
          currentBookPressure: null,
          currentBtcContext: null,
          marketEvidence: null,
          executableEconomics: {
            observedAtMs,
            costObservedAtMs: observedAtMs,
            costSource: 'TEST_RECONCILED_COSTS',
            exitPrice: 100,
            quantityCovered: true,
            residualCostBps: 14,
            volatilityBps: 4,
          },
        },
        executionAssumptions: {
          roundTripCostBps: 14,
          feeBps: null,
          slippageBps: null,
          source: 'TEST',
        },
        depth: {
          status: 'HEALTHY',
          observedAtMs,
          requiredQuantity: 2,
          availableQuantity: 3,
          levelsUsed: 1,
          quantityCovered: true,
        },
        inputProvenance: {
          btcAvailable: false,
          flowAvailable: false,
          structureAvailable: true,
          quality: { economicsAvailable: true },
        },
      });
      let snapshot: any = {
        currentPrice: side === 'LONG' ? 101 : 99,
        observedAtMs: base + 1_000,
        volatilityBps: undefined,
        currentBookPressure: null,
        currentBtcContext: null,
        marketEvidence: null,
        book: depth(base + 1_000),
      };
      const fakeRuntime = {
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        getReadiness: vi.fn(() => ({
          ready: true,
          blockers: [],
          cohortId: null,
          strategyVersion: null,
          codeCommitSha: null,
          configHash: null,
          liveExecution: false,
          readyForSoak: false,
          readyForFreeze: false,
          official: false,
          officialAuthority: false,
          liveAuthority: false,
          checks: {},
          warnings: [],
          symbolBlockers: {},
        })),
        getHealth: vi.fn(() => ({})),
        readExecutionBook: vi.fn(),
        readExitMarketSnapshot: vi.fn(() => snapshot),
        validateEntryMarket: vi.fn(),
      };
      vi.mocked(factories.createMicroBurstRuntime).mockReturnValue(fakeRuntime as never);
      vi.mocked(factories.createSharedMarketDataRuntime).mockReturnValue({
        close: vi.fn(),
        setArchiveObserver: vi.fn(),
        orderBookDataPlane: {},
        aggTradeDataPlane: {},
      } as never);
      vi.mocked(factories.createSharedLiquidityState).mockReturnValue({
        start: vi.fn(),
        close: vi.fn(),
        read: vi.fn(),
      } as never);

      try {
        await coordinator.start({
          symbols: ['ETHUSDT'],
          microBurstConfig: config,
          loadMicroBurstProvenance: () => ({
            codeCommitSha: identity.codeCommitSha,
            configHash: identity.configHash,
            cohortId: 'test-cohort',
            officialCohortReady: false,
          }),
        });
        bus.publishExecutedEntry(identity, []);
        bus.publishObservation(identity.entryId, observation(base + 100));
        bus.publishRealPositionClosed(identity.entryId, base + 200);
        setNow(base + 1_000);
        await vi.waitFor(() =>
          expect(
            coordinator.getMicroBurstProspectiveExitEntries()[0]?.observations.length,
          ).toBeGreaterThanOrEqual(2),
        );
        const firstGap = coordinator.getMicroBurstProspectiveExitEntries()[0]?.observations[1];
        expect(firstGap?.gap?.reason).toBe('EXECUTABLE_ECONOMICS_UNAVAILABLE');
        expect(firstGap?.inputProvenance.quality).toMatchObject({ economicsAvailable: false });

        await coordinator.stop();
        snapshot = {
          ...snapshot,
          observedAtMs: base + 2_000,
          volatilityBps: 4,
          book: depth(base + 2_000),
        };
        setNow(base + 2_000);
        await coordinator.start({
          symbols: ['ETHUSDT'],
          microBurstConfig: config,
          loadMicroBurstProvenance: () => ({
            codeCommitSha: identity.codeCommitSha,
            configHash: identity.configHash,
            cohortId: 'test-cohort',
            officialCohortReady: false,
          }),
        });
        await vi.waitFor(() =>
          expect(
            coordinator
              .getMicroBurstProspectiveExitEntries()[0]
              ?.observations.some(
                (item) =>
                  item.eventAtMs === base + 2_000 &&
                  item.gap === undefined &&
                  item.context.executableEconomics?.costObservedAtMs === base + 100,
              ),
          ).toBe(true),
        );
        const recovered = coordinator
          .getMicroBurstProspectiveExitEntries()[0]
          ?.observations.find((item) => item.eventAtMs === base + 2_000);
        expect(recovered?.gap).toBeUndefined();
        expect(recovered?.context.executableEconomics).toMatchObject({
          costObservedAtMs: base + 100,
        });

        snapshot = {
          ...snapshot,
          observedAtMs: base + config.exitIntelligenceMaxObservationGapMs + 101,
          book: depth(base + config.exitIntelligenceMaxObservationGapMs + 101),
        };
        setNow(snapshot.observedAtMs);
        await vi.waitFor(() =>
          expect(
            coordinator
              .getMicroBurstProspectiveExitEntries()[0]
              ?.observations.some(
                (item) =>
                  item.eventAtMs === snapshot.observedAtMs &&
                  item.gap?.reason === 'EXECUTABLE_ECONOMICS_UNAVAILABLE',
              ),
          ).toBe(true),
        );

        snapshot = null;
        setNow(base + config.exitMaxHoldMs + config.exitMaxHoldExtensionMs + 1);
        await vi.waitFor(() =>
          expect(coordinator.getMicroBurstProspectiveExitEntries()[0]?.completed).toBe(true),
        );
        expect(
          coordinator.getMicroBurstProspectiveExitEntries()[0]?.simulations.CURRENT.status,
        ).toBe('NO_EVALUABLE');
      } finally {
        await coordinator.stop();
      }
    },
  );

  it('resolves relative market-archive paths against runtime.data_dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'strategy-runtime-archive-'));
    const { coordinator } = runtimeHarness({} as never, undefined, root);
    await coordinator.start({
      symbols: ['ETHUSDT'],
      microBurstConfig: {
        enabled: true,
        mode: 'SHADOW',
        symbols: { ETHUSDT: { enabled: true } },
        marketArchive: {
          enabled: true,
          rootDir: 'micro-burst/market-data',
          sqlitePath: 'micro-burst/research.sqlite',
        },
      },
    });
    expect(existsSync(join(root, 'data/micro-burst/research.sqlite'))).toBe(true);
    expect(existsSync(join(root, 'data/micro-burst/market-data'))).toBe(true);
    expect(existsSync(join(process.cwd(), 'micro-burst'))).toBe(false);
    await coordinator.stop();
  });

  it('keeps Micro Burst startup failures isolated from the bot startup', async () => {
    const { coordinator, logger } = runtimeHarness();

    await expect(
      coordinator.start({
        symbols: ['ETHUSDT'],
        microBurstConfig: {
          enabled: true,
          mode: 'SHADOW',
          symbols: { ETHUSDT: { enabled: true } },
        },
        loadMicroBurstProvenance: () => {
          throw new Error('invalid provenance');
        },
      }),
    ).resolves.toBeUndefined();

    expect(coordinator.getMicroBurstReadiness()).toMatchObject({
      ready: false,
      blockers: ['MICRO_BURST_RUNTIME_STARTUP_FAILED', 'NOT_READY'],
      liveExecution: false,
      liveAuthority: false,
    });
    // The startup failure is the error; the readiness consequence is telemetry.
    expect(logger.error).toHaveBeenCalledWith('micro_burst_runtime_startup_failed', {
      error: 'Error: invalid provenance',
    });
    expect(logger.error).not.toHaveBeenCalledWith(
      'MICRO_BURST_PROSPECTIVE_COHORT_NOT_READY',
      expect.anything(),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'MICRO_BURST_PROSPECTIVE_COHORT_NOT_READY',
      expect.objectContaining({ ready: false }),
    );
  });

  it('keeps concrete runtime construction in the composition root only', () => {
    const composition = readFileSync(
      resolve(__dirname, '../bootstrap/TradingComposition.ts'),
      'utf8',
    );
    const runtime = readFileSync(resolve(__dirname, './BotRuntime.ts'), 'utf8');

    expect(composition).not.toMatch(/new SharedMarketDataRuntime\(/);
    expect(composition).not.toMatch(/aegis|momentumRide/i);
    expect(composition).not.toMatch(/new MicroBurstRuntime\(/);
    expect(composition.match(/new StrategyRuntimeCoordinator\(/g) ?? []).toHaveLength(1);
    expect(runtime).not.toMatch(/new [A-Z]\w+(Coordinator|Runtime|Service)\(/);
  });

  it('keeps execution authority outside the runtime coordinator', () => {
    const coordinatorSource = readFileSync(
      resolve(__dirname, 'StrategyRuntimeCoordinator.ts'),
      'utf8',
    );

    expect(coordinatorSource).not.toContain('StrategyExecutionPort');
    expect(coordinatorSource).not.toContain('OrderExecutionService');
    expect(coordinatorSource).not.toMatch(/\.marketOpen\(/);
    expect(coordinatorSource).not.toMatch(/\.placeStopClose\(/);
    expect(coordinatorSource).not.toMatch(/\.placeTpClose\(/);
    expect(coordinatorSource).not.toMatch(/\.closeSideMarketSafe\(/);
  });
});
