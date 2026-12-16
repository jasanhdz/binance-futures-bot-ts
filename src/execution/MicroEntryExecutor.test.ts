import { describe, expect, it, vi } from 'vitest';
import { MicroEntryExecutor } from './MicroEntryExecutor';
import { RiskEngine } from '../risk/RiskEngine';
import { RuntimeTasks } from '../runtime/RuntimeTasks';
import { KeyedMutex } from '../shared/KeyedMutex';
import { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import { createMicroBurstIdentity } from '../strategies/micro-burst/domain/MicroBurstIdentity';
import { testLogger } from '../testing/runtimeFixtures';

function storeFactory() {
  const stores = new Map<string, any>();
  const make = (): any => {
    let state: any = { mode: 'IDLE' };
    return {
      get: () => state,
      set: (patch: any) => (state = { ...state, ...patch }),
      reset: vi.fn(),
      flush: vi.fn(async () => undefined),
      forSymbol: (symbol: string) => stores.get(symbol) ?? stores.set(symbol, make()).get(symbol),
    };
  };
  return make();
}

function harness(maxOpenPositions = 1) {
  const states = new SymbolStateRegistry(storeFactory());
  const tasks = new RuntimeTasks();
  const locks = new KeyedMutex();
  const denied: Record<string, unknown>[] = [];
  const execute = vi.fn(async (intent: any) => ({
    status: 'DENIED' as const,
    identity: intent.identity,
    tradeId: intent.tradeId,
    symbol: intent.symbol,
    side: intent.side,
    reason: 'STRATEGY_NOT_LIVE' as const,
    metadata: {},
  }));
  const config = {
    enabled: true,
    mode: 'LIVE',
    symbols: { ETHUSDT: { enabled: true }, BTCUSDT: { enabled: true } },
    exitPolicy: { contextualPolicyVersion: 'MICRO' },
    contextualRisk: {
      sizingMode: 'RISK_PER_TRADE',
      perTradePct: 0.005,
      maxLeverage: 5,
      maxConsecutiveNetLosses: 3,
      resetMode: 'OPERATOR',
      feeReserveBps: 14,
      stopStressBps: 10,
    },
  };
  const limits = {
    perTradePct: 0.005,
    maxLeverage: 5,
    maxOpenPositions,
    maxConsecutiveLosses: 3,
    maxTradesPerDay: 20,
    minCooldownMs: 0,
    dailyLossStopPct: 0.03,
    maxLiquidityStress: 0.7,
    requireBrackets: true,
    feeReserveBps: 14,
    stopStressBps: 10,
  };
  const risk = new RiskEngine({
    limits: () => limits,
    session: {
      initializeDailyStartBalance: vi.fn(),
      setDailyPnlPct: vi.fn(),
      snapshot: () => ({ dailyStartBalance: 1_000 }),
      strategySnapshot: () => ({ tradesToday: 0, consecutiveLosses: 0 }),
      timeSinceLastExitMs: () => Infinity,
    } as any,
    netLoss: () => ({ consecutiveLosses: 0 }),
    readClosedOutcomes: async () => [],
    readLiquidity: () => ({ status: 'FRESH', stress: 0 }),
    openPositionSymbols: () => states.openSymbols(),
  });
  const book = {
    status: 'HEALTHY' as const,
    observedAtMs: Date.now(),
    askDepth: [{ price: 100.01, qty: 100 }],
    bidDepth: [{ price: 99.99, qty: 100 }],
  };
  const entries = new MicroEntryExecutor({
    settings: {
      getMicroBurstConfig: () => structuredClone(config) as any,
      getMicroBurstProvenance: () =>
        ({ codeCommitSha: 'b'.repeat(40), configHash: 'a'.repeat(64) }) as any,
    },
    identity: createMicroBurstIdentity('b'.repeat(40), 'a'.repeat(64)),
    exchange: {
      readMicroBurstEntryRisk: vi.fn(),
      readMicroBurstExitCosts: vi.fn(),
      readMicroBurstSettlement: vi.fn(),
      readTriggeredStop: vi.fn(),
      readFreshActivePosition: vi.fn(),
      hasOpenPosition: vi.fn(async () => false),
      getUSDTBalance: vi.fn(async () => 1_000),
      getSymbolFilters: vi.fn(async () => ({
        tickSize: 0.01,
        stepSize: 0.001,
        pricePrecision: 2,
        qtyPrecision: 3,
        minNotional: 5,
      })),
    } as any,
    logger: testLogger(),
    coordinators: {
      entry: { blockedReason: () => undefined },
      stop: { blockedReason: () => undefined },
      close: { blockedReason: () => undefined },
    },
    execute,
    market: {
      validateMicroBurstEntryMarket: () => undefined,
      readMicroBurstExecutionBook: () => book,
    },
    risk,
    settlement: {
      blockedReason: () => undefined,
      hasPendingSafety: () => false,
      reconciling: false,
    },
    states,
    tasks,
    locks,
    notifier: {
      entryDenied: (sample: Record<string, unknown>) => denied.push(sample),
      entryOutcome: vi.fn(),
    } as any,
    admissionDiagnostics: { record: vi.fn() },
    historyLogger: { logTradeOpen: vi.fn() } as any,
    riskSession: { recordConfirmedOpen: vi.fn() },
  });
  const request = (symbol: string) => ({
    symbol,
    side: 'LONG' as const,
    signalId: `signal-${symbol}`,
    strategyVersion: 'MICRO',
    requestedAt: Date.now(),
    leverage: 30,
    positionFraction: 0.9,
    structuralStopPrice: 99,
    destinationPrice: 102,
    diagnostics: { episodeId: `MB-EP-${symbol}`, decisionId: `decision-${symbol}` },
  });
  return { entries, locks, execute, denied, states, request, tasks };
}

describe('MicroEntryExecutor', () => {
  it('a busy symbol never blocks an entry on another symbol', async () => {
    const h = harness();
    const release = h.locks.tryAcquire('ETHUSDT')!;
    expect(await h.entries.open(h.request('ETHUSDT'))).toBe(false);
    expect(h.denied[h.denied.length - 1]?.reason).toBe('MICRO_SYMBOL_BUSY');
    await h.entries.open(h.request('BTCUSDT'));
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.execute.mock.calls[0][0].symbol).toBe('BTCUSDT');
    release();
  });

  it('ignores the signal tier leverage and sizes by risk with the smallest sufficient leverage', async () => {
    const h = harness();
    await h.entries.open(h.request('BTCUSDT'));
    const intent = h.execute.mock.calls[0][0];
    // 1% stop, 0.5% of 1000 USDT equity: notional ~403 USDT fits 1000 USDT at 1x.
    expect(intent.leverage).toBe(1);
    expect(intent.positionFraction).toBe(1);
  });

  it('enforces max open positions across symbols', async () => {
    const h = harness(1);
    h.states.forSymbol('ETHUSDT').set({ mode: 'LONG_RIDE' });
    expect(await h.entries.open(h.request('BTCUSDT'))).toBe(false);
    expect(h.denied[h.denied.length - 1]?.reason).toBe('max_open_positions_reached');
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('refuses new entries once admission is closed (shutdown/startup)', async () => {
    const h = harness();
    h.tasks.acceptingEntries = false;
    expect(await h.entries.open(h.request('BTCUSDT'))).toBe(false);
    expect(h.denied[h.denied.length - 1]?.reason).toBe('ENTRY_ADMISSION_CLOSED');
  });
});
