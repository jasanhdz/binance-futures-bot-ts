import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MicroBurstNetLossLedger } from '../persistence/MicroBurstNetLossLedger';
import { runRiskReset } from '../risk/RiskResetCli';
import { MicroEntryExecutor } from './MicroEntryExecutor';
import { RiskEngine } from '../risk/RiskEngine';
import { RuntimeTasks } from '../runtime/RuntimeTasks';
import { KeyedMutex } from '../shared/KeyedMutex';
import { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import { createMicroBurstIdentity } from '../strategies/micro-burst/domain/MicroBurstIdentity';
import { testLogger } from '../testing/runtimeFixtures';
import {
  InMemorySymbolEntryBlocks,
  migrateLegacySymbolBlocks,
  type SymbolEntryBlocks,
} from '../risk/SymbolEntryBlocks';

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

function harness(
  maxOpenPositions = 1,
  symbolBlocks: SymbolEntryBlocks = new InMemorySymbolEntryBlocks(),
) {
  let now = Date.now();
  const closeUnprotected = vi.fn(async (_symbol: string, _store: unknown) => true);
  const notifyError = vi.fn(async () => undefined);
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
      error: notifyError,
    } as any,
    admissionDiagnostics: { record: vi.fn() },
    historyLogger: { logTradeOpen: vi.fn() } as any,
    riskSession: { recordConfirmedOpen: vi.fn() },
    closeUnprotected,
    blockSymbolAfterStopFailureMs: 3_600_000,
    symbolBlocks,
    now: () => now,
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
  return {
    entries,
    locks,
    execute,
    denied,
    states,
    request,
    tasks,
    closeUnprotected,
    notifyError,
    symbolBlocks,
    now: () => now,
    advance: (ms: number) => (now += ms),
  };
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

  it.each([
    ['stopRejected', { stopRejected: true, stopRejectCode: -2021 }, 'STOP_REJECTED_-2021'],
    ['unprotectedTimeout', { unprotectedTimeout: true }, 'STOP_UNCONFIRMED_TIMEOUT'],
  ] as const)(
    'closes immediately through the durable close and blocks the symbol on %s',
    async (_name, failure, reason) => {
      const h = harness();
      h.execute.mockImplementationOnce(
        async (intent: any) =>
          ({
            status: 'FAILED' as const,
            identity: intent.identity,
            tradeId: intent.tradeId,
            symbol: intent.symbol,
            side: intent.side,
            reason: 'BRACKETS_FAILED' as const,
            metadata: {
              positionStillOpen: true,
              protectionPending: true,
              orderId: 'order-1',
              entryPrice: 100,
              quantity: 2,
              ...failure,
            },
          }) as any,
      );
      expect(await h.entries.open(h.request('ETHUSDT'))).toBe(false);
      const store = h.states.forSymbol('ETHUSDT');
      expect(h.closeUnprotected).toHaveBeenCalledExactlyOnceWith('ETHUSDT', store);
      // The close runs on the owned position state written by the failed entry.
      expect(store.get()).toMatchObject({ mode: 'LONG_RIDE', positionOwner: 'BOT' });
      expect(h.symbolBlocks.activeSymbolBlock('ETHUSDT', h.now())).toMatchObject({ reason });
      expect(h.notifyError).toHaveBeenCalledWith(
        'ETHUSDT',
        'UNPROTECTED_POSITION_CLOSED',
        expect.stringContaining(reason),
      );
      // Position closed and its accounting settled: only the stop-failure block remains.
      store.set({ mode: 'IDLE', positionOwner: undefined, microBurstPnlUnverified: undefined });
      expect(await h.entries.open(h.request('ETHUSDT'))).toBe(false);
      expect(h.denied[h.denied.length - 1]?.reason).toBe('SYMBOL_BLOCKED_AFTER_STOP_FAILURE');
      expect(h.execute).toHaveBeenCalledTimes(1);
      // Other symbols are unaffected; the block lifts after the configured cooldown.
      await h.entries.open(h.request('BTCUSDT'));
      expect(h.execute).toHaveBeenCalledTimes(2);
      h.advance(3_600_001);
      await h.entries.open(h.request('ETHUSDT'));
      expect(h.execute).toHaveBeenCalledTimes(3);
    },
  );

  it('does not close on an ordinary pending protection without a stop failure verdict', async () => {
    const h = harness();
    h.execute.mockImplementationOnce(
      async (intent: any) =>
        ({
          status: 'FAILED' as const,
          identity: intent.identity,
          tradeId: intent.tradeId,
          symbol: intent.symbol,
          reason: 'POSITION_CONFIRMATION_FAILED' as const,
          metadata: { positionStillOpen: true },
        }) as any,
    );
    await h.entries.open(h.request('ETHUSDT'));
    expect(h.closeUnprotected).not.toHaveBeenCalled();
    expect(h.symbolBlocks.activeSymbolBlocks(h.now())).toEqual([]);
  });

  it('persists the stop-failure block in the ledger, where risk:reset clears it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'symbol-block-'));
    try {
      const databasePath = path.join(dir, 'ledger.sqlite');
      const ledgerOptions = {
        databasePath,
        account: 'binance-key-synthetic',
        environment: 'testnet',
      };
      const ledger = new MicroBurstNetLossLedger(ledgerOptions);
      const h = harness(1, ledger);
      h.execute.mockImplementationOnce(
        async (intent: any) =>
          ({
            status: 'FAILED' as const,
            identity: intent.identity,
            tradeId: intent.tradeId,
            symbol: intent.symbol,
            side: intent.side,
            reason: 'BRACKETS_FAILED' as const,
            metadata: { positionStillOpen: true, stopRejected: true, stopRejectCode: -2021 },
          }) as any,
      );
      await h.entries.open(h.request('ETHUSDT'));
      ledger.close();

      // A restarted bot (fresh ledger handle) still sees the block.
      const reopened = new MicroBurstNetLossLedger(ledgerOptions);
      expect(reopened.activeSymbolBlocks(Date.now())).toMatchObject([
        { symbol: 'ETHUSDT', reason: 'STOP_REJECTED_-2021' },
      ]);
      const status = runRiskReset({ databasePath, actor: 'test', statusOnly: true });
      expect(status.symbolBlocks.map((block) => block.symbol)).toEqual(['ETHUSDT']);

      const reset = runRiskReset({
        databasePath,
        reason: 'stop reviewed',
        actor: 'cli:test',
        statusOnly: false,
      });
      expect(reset).toMatchObject({ action: 'RESET', clearedSymbols: ['ETHUSDT'] });
      // The running bot's handle observes the CLI reset immediately.
      expect(reopened.activeSymbolBlock('ETHUSDT', Date.now())).toBeNull();
      expect(reopened.commandHistory()[0]).toMatchObject({
        action: 'CLEAR_SYMBOL_BLOCKS',
        actor: 'cli:test',
      });
      reopened.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates a legacy state-file block into the shared store', () => {
    const blocks = new InMemorySymbolEntryBlocks();
    const states = new SymbolStateRegistry(storeFactory());
    const now = 1_000_000;
    states.forSymbol('ETHUSDT').set({ entryBlockedUntilMs: now + 60_000, entryBlockedReason: 'X' });
    states.forSymbol('BTCUSDT').set({ entryBlockedUntilMs: now - 1, entryBlockedReason: 'OLD' });
    migrateLegacySymbolBlocks(['ETHUSDT', 'BTCUSDT'], states, blocks, testLogger(), now);
    expect(blocks.activeSymbolBlocks(now)).toMatchObject([{ symbol: 'ETHUSDT', reason: 'X' }]);
    for (const symbol of ['ETHUSDT', 'BTCUSDT'])
      expect(states.forSymbol(symbol).get().entryBlockedUntilMs).toBeUndefined();
  });
});
