import { describe, expect, it, vi } from 'vitest';
import { testPositionSupervisor } from '../testing/runtimeFixtures';

const microState = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  mode: 'LONG_RIDE',
  positionOwner: 'BOT',
  lastStrategy: 'MICRO_BURST',
  lastSide: 'LONG',
  lastTradeId: 'micro-1',
  ...extra,
});

function storeOf(state: Record<string, unknown>) {
  return {
    get: () => state as never,
    set: vi.fn((patch: Record<string, unknown>) => Object.assign(state, patch) as never),
    reset: vi.fn(),
    flush: vi.fn(async () => undefined),
  };
}

describe('PositionSupervisor', () => {
  it('reconciles MISSING before and without asking for a technical exit context', async () => {
    const state = microState();
    const store = storeOf(state);
    const protection = {
      superviseMicroStop: vi.fn().mockResolvedValue({ status: 'MISSING' }),
      reconcileMissingMicroPosition: vi.fn().mockResolvedValue(true),
    };
    const market = { readMicroBurstExitMarket: vi.fn(), readMicroBurstExecutionBook: vi.fn() };
    const supervisor = testPositionSupervisor({ protection: protection as never, market, store });
    await supervisor.managePositionByOwner('ETHUSDT', state as never, store);
    expect(protection.reconcileMissingMicroPosition).toHaveBeenCalledWith('ETHUSDT', store);
    expect(market.readMicroBurstExitMarket).not.toHaveBeenCalled();
  });

  it('supervises open positions only; adoption runs only on flat symbols', async () => {
    let state: Record<string, unknown> = { mode: 'LONG_RIDE', positionOwner: 'EXTERNAL' };
    const store = { get: () => state as never, set: vi.fn(), reset: vi.fn() };
    const lifecycle = { manage: vi.fn(async () => ({}) as never) };
    const recovery = { tryAdoptManualPositionRuntime: vi.fn(async () => false) };
    const supervisor = testPositionSupervisor({ store, lifecycle, recovery });
    await supervisor.supervise('ETHUSDT');
    await supervisor.adopt('ETHUSDT');
    expect(lifecycle.manage).toHaveBeenCalledTimes(1);
    expect(recovery.tryAdoptManualPositionRuntime).not.toHaveBeenCalled();
    state = { mode: 'IDLE' };
    await supervisor.supervise('ETHUSDT');
    await supervisor.adopt('ETHUSDT');
    expect(lifecycle.manage).toHaveBeenCalledTimes(1);
    expect(recovery.tryAdoptManualPositionRuntime).toHaveBeenCalledWith('ETHUSDT');
  });

  it.each([false, true])(
    'supervises Micro protection before missing-market routing (contextual=%s)',
    async (contextual) => {
      const order: string[] = [];
      const state = microState();
      const store = storeOf(state);
      const supervisor = testPositionSupervisor({
        store,
        protection: {
          superviseMicroStop: vi.fn(async () => {
            order.push('stop');
            return { status: 'PROTECTED' };
          }),
        } as never,
        market: {
          readMicroBurstExitMarket: vi.fn(() => {
            order.push('market');
            return null;
          }),
          readMicroBurstExecutionBook: vi.fn(),
        },
        settings: {
          getMicroBurstConfig: () =>
            ({ exitPolicy: contextual ? { contextualPolicyVersion: 'MICRO' } : {} }) as never,
        },
        router: {
          route: vi.fn(async () => {
            order.push('research');
            return { status: 'MANAGED' } as never;
          }),
        },
      });
      await supervisor.managePositionByOwner('ETHUSDT', state as never, store);
      expect(order).toEqual(contextual ? ['stop', 'market', 'research'] : ['stop', 'market']);
    },
  );

  it('does not emergency-close when Micro order visibility is temporarily unknown', async () => {
    const state = microState();
    const store = storeOf(state);
    const close = { blocksPosition: () => false, reconcile: vi.fn(), closeManaged: vi.fn() };
    const notifier = { error: vi.fn(async () => undefined) };
    const supervisor = testPositionSupervisor({
      store,
      close,
      notifier,
      protection: {
        superviseMicroStop: vi
          .fn()
          .mockResolvedValue({ status: 'UNKNOWN', reason: 'CLOSE_ORDER_READ_FAILED' }),
      } as never,
    });
    await supervisor.managePositionByOwner('ETHUSDT', { ...state } as never, store);
    expect(close.closeManaged).not.toHaveBeenCalled();
    expect(store.set).toHaveBeenCalledWith({
      microProtectionBlocked: true,
      bracketsAttached: false,
    });
    expect(notifier.error).toHaveBeenCalledWith(
      'ETHUSDT',
      'MICRO STOP SUPERVISION UNKNOWN',
      'CLOSE_ORDER_READ_FAILED',
    );
  });

  it('does not emergency-close on a read failure (only an explicit verdict authorizes it)', async () => {
    const state = microState();
    const store = storeOf(state);
    const close = { blocksPosition: () => false, reconcile: vi.fn(), closeManaged: vi.fn() };
    const supervisor = testPositionSupervisor({
      store,
      close,
      protection: { superviseMicroStop: vi.fn().mockRejectedValue(new Error('timeout')) } as never,
    });
    await supervisor.managePositionByOwner('ETHUSDT', { ...state } as never, store);
    expect(close.closeManaged).not.toHaveBeenCalled();
    expect(store.set).toHaveBeenCalledWith({
      microProtectionBlocked: true,
      bracketsAttached: false,
    });
  });

  it('closes through the durable close journal when protection requires recovery', async () => {
    const state = microState();
    const store = storeOf(state);
    const close = {
      blocksPosition: () => false,
      reconcile: vi.fn(),
      closeManaged: vi.fn(async () => true),
    };
    const notifier = { error: vi.fn(async () => undefined) };
    const protection = {
      superviseMicroStop: vi
        .fn()
        .mockResolvedValue({ status: 'RECOVERY_REQUIRED', reason: 'stop unavailable' }),
    };
    const supervisor = testPositionSupervisor({
      store,
      close,
      notifier,
      protection: protection as never,
    });
    const snapshot = { ...state };
    await supervisor.managePositionByOwner('ETHUSDT', snapshot as never, store);
    expect(close.closeManaged).toHaveBeenCalledWith('ETHUSDT', store, protection, snapshot);
    expect(notifier.error).toHaveBeenCalledWith(
      'ETHUSDT',
      'MICRO STOP RECOVERY',
      expect.any(Error),
    );
  });

  it('keeps Micro quarantined when the emergency close fails', async () => {
    const state = microState({ mode: 'SHORT_RIDE', lastSide: 'SHORT' });
    const store = storeOf(state);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const supervisor = testPositionSupervisor({
      store,
      logger,
      close: {
        blocksPosition: () => false,
        reconcile: vi.fn(),
        closeManaged: vi.fn().mockRejectedValue(new Error('close unavailable')),
      },
      protection: {
        superviseMicroStop: vi
          .fn()
          .mockResolvedValue({ status: 'RECOVERY_REQUIRED', reason: 'stop unavailable' }),
      } as never,
    });
    await supervisor.managePositionByOwner('ETHUSDT', { ...state } as never, store);
    expect(state.microProtectionBlocked).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      'micro_stop_recovery_emergency_close_failed',
      expect.objectContaining({ symbol: 'ETHUSDT' }),
    );
  });

  it('reconciles a pending durable close instead of evaluating exits', async () => {
    const state = microState();
    const store = storeOf(state);
    const protection = { superviseMicroStop: vi.fn() };
    const close = { blocksPosition: () => true, reconcile: vi.fn(), closeManaged: vi.fn() };
    const supervisor = testPositionSupervisor({ store, close, protection: protection as never });
    await supervisor.managePositionByOwner('ETHUSDT', state as never, store);
    expect(close.reconcile).toHaveBeenCalledTimes(1);
    expect(protection.superviseMicroStop).not.toHaveBeenCalled();
  });

  it('routes manual and retired-strategy positions to generic protection', async () => {
    const lifecycle = { manage: vi.fn(async () => ({}) as never) };
    const supervisor = testPositionSupervisor({ lifecycle });
    const state = { mode: 'LONG_RIDE', positionOwner: 'EXTERNAL' };
    await supervisor.managePositionByOwner('ETHUSDT', state as never, storeOf(state));
    expect(lifecycle.manage).toHaveBeenCalledTimes(1);
  });
});
