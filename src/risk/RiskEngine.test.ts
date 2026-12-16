import { describe, expect, it, vi } from 'vitest';
import { RiskEngine, evaluateAdmission, type AdmissionContext } from './RiskEngine';
import type { RiskConfig } from '../config/views';

const allowed: AdmissionContext = {
  symbolHasPosition: false,
  openPositions: 0,
  maxOpenPositions: 1,
  tradesToday: 0,
  maxTradesPerDay: 20,
  consecutiveLosses: 0,
  maxConsecutiveLosses: 3,
  timeSinceLastExitMs: Infinity,
  minCooldownMs: 900_000,
  liquidityFresh: true,
  liquidityStress: 0.1,
  maxLiquidityStress: 0.7,
  dailyPnlPct: 0,
  dailyLossStopPct: 0.03,
};

const limits: RiskConfig = {
  perTradePct: 0.005,
  maxLeverage: 5,
  maxOpenPositions: 1,
  maxConsecutiveLosses: 3,
  maxTradesPerDay: 20,
  minCooldownMs: 900_000,
  dailyLossStopPct: 0.03,
  maxLiquidityStress: 0.7,
  requireBrackets: true,
  feeReserveBps: 14,
  stopStressBps: 10,
};

describe('evaluateAdmission', () => {
  it.each<[string, Partial<AdmissionContext>, string]>([
    ['allows a clean entry', {}, 'risk_admission_allowed'],
    [
      'ledger halt wins',
      { haltReason: 'MICRO_NET_LOSS_HALTED', symbolHasPosition: true },
      'MICRO_NET_LOSS_HALTED',
    ],
    ['stale liquidity data', { liquidityFresh: false }, 'LIQUIDITY_DATA_NOT_FRESH'],
    ['position already open on the symbol', { symbolHasPosition: true }, 'position_already_open'],
    ['max open positions across symbols', { openPositions: 1 }, 'max_open_positions_reached'],
    ['max trades per day', { tradesToday: 20 }, 'max_trades_per_day_reached'],
    ['consecutive-loss halt threshold', { consecutiveLosses: 3 }, 'max_consecutive_losses_reached'],
    ['cooldown since last exit', { timeSinceLastExitMs: 1_000 }, 'cooldown_active'],
    ['liquidity stress above the limit', { liquidityStress: 0.71 }, 'liquidity_stress_block'],
    [
      'unknown liquidity stress is never safe',
      { liquidityStress: Number.NaN },
      'liquidity_stress_block',
    ],
    ['daily loss stop', { dailyPnlPct: -0.03 }, 'daily_loss_stop_reached'],
    [
      'higher open-position limit admits a second symbol',
      { openPositions: 1, maxOpenPositions: 2 },
      'risk_admission_allowed',
    ],
  ])('%s', (_name, override, reason) => {
    expect(evaluateAdmission({ ...allowed, ...override }).reason).toBe(reason);
  });
});

function engine(
  overrides: { open?: string[]; ledger?: unknown; limits?: Partial<RiskConfig> } = {},
) {
  const session = {
    initializeDailyStartBalance: vi.fn(),
    setDailyPnlPct: vi.fn(),
    snapshot: vi.fn(() => ({ dailyStartBalance: 1_000 })),
    strategySnapshot: vi.fn(() => ({ tradesToday: 0, consecutiveLosses: 0 })),
    timeSinceLastExitMs: vi.fn(() => Infinity),
  };
  const risk = new RiskEngine({
    limits: () => ({ ...limits, ...overrides.limits }),
    session: session as never,
    netLoss: () => ('ledger' in overrides ? overrides.ledger : { consecutiveLosses: 0 }) as never,
    readClosedOutcomes: async () => [
      { closedAt: new Date(Date.UTC(2026, 0, 2, 1)).toISOString(), pnlUsdt: -40 } as never,
      { closedAt: new Date(Date.UTC(2026, 0, 1, 1)).toISOString(), pnlUsdt: -500 } as never,
    ],
    readLiquidity: () => ({ status: 'FRESH', stress: 0 }),
    openPositionSymbols: () => overrides.open ?? [],
  });
  return { risk, session };
}

describe('RiskEngine', () => {
  const requestedAt = Date.UTC(2026, 0, 2, 12);

  it('computes the daily loss from today’s verified outcomes only', async () => {
    const { risk, session } = engine();
    const decision = await risk.assessEntry({
      symbol: 'ETHUSDT',
      requestedAt,
      symbolHasPosition: false,
      equity: 1_000,
    });
    expect(session.initializeDailyStartBalance).toHaveBeenCalledWith(1_000, requestedAt);
    expect(session.setDailyPnlPct).toHaveBeenCalledWith(-0.04);
    expect(decision).toEqual({ allowed: false, reason: 'daily_loss_stop_reached' });
  });

  it('refuses entries without the durable net-loss ledger', async () => {
    const { risk } = engine({ ledger: undefined });
    expect(
      await risk.assessEntry({ symbol: 'ETHUSDT', requestedAt, symbolHasPosition: false }),
    ).toEqual({ allowed: false, reason: 'MICRO_NET_LOSS_LEDGER_UNAVAILABLE' });
  });

  it('uses the ledger streak against max_consecutive_losses', async () => {
    const { risk } = engine({
      ledger: { consecutiveLosses: 2 },
      limits: { maxConsecutiveLosses: 2, dailyLossStopPct: 1 },
    });
    expect(
      (await risk.assessEntry({ symbol: 'ETHUSDT', requestedAt, symbolHasPosition: false })).reason,
    ).toBe('max_consecutive_losses_reached');
  });

  it('reserves entry slots synchronously across symbols', () => {
    const { risk } = engine();
    const eth = risk.reserveEntry('ETHUSDT');
    expect(eth.acquired).toBe(true);
    expect(risk.reserveEntry('ETHUSDT')).toEqual({ acquired: false, reason: 'SYMBOL_BUSY' });
    expect(risk.reserveEntry('BTCUSDT')).toEqual({
      acquired: false,
      reason: 'max_open_positions_reached',
    });
    if (eth.acquired) eth.release();
    expect(risk.reserveEntry('BTCUSDT').acquired).toBe(true);
  });

  it('counts persisted open positions and allows more symbols when the limit is higher', () => {
    const { risk } = engine({ open: ['SOLUSDT'], limits: { maxOpenPositions: 2 } });
    expect(risk.reserveEntry('ETHUSDT').acquired).toBe(true);
    expect(risk.reserveEntry('BTCUSDT')).toMatchObject({ acquired: false });
    expect(risk.occupiedSlots('SOLUSDT')).toBe(1);
  });

  it('sizes with the configured risk limits', () => {
    const { risk } = engine();
    const plan = risk.planPosition({
      side: 'LONG',
      equity: 1_000,
      availableBalance: 150,
      entryPrice: 100,
      stopPrice: 99,
      stepSize: 0.001,
      minNotional: 5,
    });
    expect(plan).toMatchObject({ valid: true, leverage: 3, quantity: 4.032 });
    expect(plan.expectedLossAtStop).toBeLessThanOrEqual(5);
  });
});
