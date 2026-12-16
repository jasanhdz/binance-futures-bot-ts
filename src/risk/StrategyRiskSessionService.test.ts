import { describe, expect, it, vi } from 'vitest';
import { type BotState } from '../shared/types';
import { type StateStore } from '../persistence/StateStore';
import { StrategyRiskSessionService } from './StrategyRiskSessionService';

function store(initial: Partial<BotState> = {}): StateStore {
  let state = { mode: 'IDLE', ...initial } as BotState;
  return {
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
      return state;
    },
    reset: () => {
      state = { mode: 'IDLE' } as BotState;
    },
  };
}

function fixture(
  options: {
    now?: number;
    state?: StateStore;
    outcomes?: Array<{ tradeId: string; closedAt: string; pnlUsdt: number }>;
  } = {},
) {
  let currentTime = options.now ?? Date.UTC(2026, 7, 31, 12);
  const state = options.state ?? store();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new StrategyRiskSessionService({
    state,
    logger,
    getTradingMode: () => 'MICRO_LIVE',
    readClosedOutcomes: vi.fn(async () => options.outcomes ?? []),
    now: () => currentTime,
  });
  return {
    service,
    state,
    logger,
    setNow: (value: number) => {
      currentTime = value;
    },
  };
}

describe('StrategyRiskSessionService', () => {
  it('restores daily counters, micro counters and the micro loss streak', async () => {
    const now = Date.UTC(2026, 7, 31, 12);
    const dayKey = Math.floor(now / 86_400_000);
    const state = store({
      dailyRisk: {
        dayKey,
        tradesToday: 3,
        strategyTradesToday: { MICRO_BURST: 3 },
        dailyStartBalance: 125,
      },
    });
    const outcomes = [
      { tradeId: 'MICRO-BURST-1', closedAt: '2026-08-31T08:00:00.000Z', pnlUsdt: -1 },
      { tradeId: 'MICRO-BURST-2', closedAt: '2026-08-31T09:00:00.000Z', pnlUsdt: -2 },
    ];
    const { service } = fixture({ now, state, outcomes });

    await service.restore();

    expect(service.snapshot()).toMatchObject({
      tradesToday: 3,
      consecutiveLosses: 2,
      dailyStartBalance: 125,
      lastTradeDayReset: dayKey,
    });
    expect(service.strategySnapshot('MICRO_BURST', now).tradesToday).toBe(3);
  });

  it('records confirmed opens atomically in global and strategy daily state', async () => {
    const { service, state } = fixture();
    await service.restore();
    const openedAt = Date.UTC(2026, 7, 31, 12, 5);

    service.recordConfirmedOpen({ strategyId: 'MICRO_BURST', openedAt });

    expect(service.snapshot()).toMatchObject({ tradesToday: 1 });
    expect(service.strategySnapshot('MICRO_BURST', openedAt).tradesToday).toBe(1);
    expect(state.get().dailyRisk).toMatchObject({
      tradesToday: 1,
      strategyTradesToday: { MICRO_BURST: 1 },
    });
  });

  it('counts each distinct micro loss once in the strategy ledger', async () => {
    const { service } = fixture();
    await service.restore();
    const close = {
      strategyId: 'MICRO_BURST' as const,
      symbol: 'BTCUSDT',
      tradeId: 'MICRO-BURST-close-1',
      pnlUsdt: -1,
      closedAt: Date.UTC(2026, 7, 31, 12, 10),
      reason: 'STOP_LOSS',
    };

    service.recordStrategyClose(close);
    service.recordStrategyClose(close);

    expect(service.snapshot().consecutiveLosses).toBe(1);
    expect(service.strategySnapshot('MICRO_BURST', close.closedAt).consecutiveLosses).toBe(1);
  });

  it('resets all session counters and daily balance when the UTC day advances', async () => {
    const now = Date.UTC(2026, 7, 31, 23, 50);
    const { service, state, setNow } = fixture({ now });
    await service.restore();
    service.initializeDailyStartBalance(100, now);
    service.setDailyPnlPct(-0.02);
    service.recordConfirmedOpen({ strategyId: 'MICRO_BURST', openedAt: now });
    const nextDay = Date.UTC(2026, 8, 1, 0, 1);
    setNow(nextDay);

    service.checkDailyReset();

    expect(service.snapshot()).toEqual({
      tradesToday: 0,
      consecutiveLosses: 0,
      dailyStartBalance: null,
      dailyPnlPct: undefined,
      lastTradeDayReset: Math.floor(nextDay / 86_400_000),
    });
    expect(state.get().dailyRisk).toMatchObject({
      tradesToday: 0,
      strategyTradesToday: { MICRO_BURST: 0 },
      dailyStartBalance: null,
    });
  });

  it('fails closed when durable risk recovery cannot be completed', async () => {
    const state = store();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const service = new StrategyRiskSessionService({
      state,
      logger,
      getTradingMode: () => 'MICRO_LIVE',
      readClosedOutcomes: async () => {
        throw new Error('history unavailable');
      },
    });

    await expect(service.restore()).rejects.toThrow('STRATEGY_RISK_SESSION_RECOVERY_FAILED');
    expect(logger.error).toHaveBeenCalledWith(
      'strategy_risk_session_recovery_failed',
      expect.objectContaining({ error: expect.stringContaining('history unavailable') }),
    );
  });
});
