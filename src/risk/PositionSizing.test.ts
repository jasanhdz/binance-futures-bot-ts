import { describe, expect, it } from 'vitest';
import {
  estimateLiquidationPrice,
  floorToStep,
  sizePosition,
  type PositionSizingInput,
} from './PositionSizing';
import { GRID_STEPS, onGridValues } from '../testing/tickGrid';

const base: PositionSizingInput = {
  side: 'LONG',
  equity: 1_000,
  availableBalance: 1_000,
  entryPrice: 100,
  stopPrice: 99, // 1% stop
  perTradePct: 0.005, // 5 USDT budget
  roundTripFeeFraction: 0.0014,
  stopStressFraction: 0.001,
  maxLeverage: 5,
  stepSize: 0.001,
  minNotional: 5,
};

describe('floorToStep', () => {
  it.each([
    [0.3, 0.1, 0.3],
    [1.23456, 0.001, 1.234],
    [7.9999999, 1, 7],
    [0.0009, 0.001, 0],
    [-1, 0.001, 0],
  ])('floors %s to step %s -> %s', (quantity, step, expected) => {
    expect(floorToStep(quantity, step)).toBe(expected);
  });
});

describe('sizePosition', () => {
  // lossPerNotional = 0.01 + 0.0014 + 0.001 = 0.0124 -> target = 5 / 0.0124 = 403.2258 USDT
  it.each<[string, Partial<PositionSizingInput>, Partial<ReturnType<typeof sizePosition>>]>([
    [
      'risk budget fits at 1x when the balance covers the notional',
      {},
      { valid: true, leverage: 1, quantity: 4.032, cappedByMargin: false },
    ],
    [
      'smallest leverage that fits a small balance',
      { availableBalance: 150 },
      { valid: true, leverage: 3, quantity: 4.032 },
    ],
    [
      'shrinks the notional when even max leverage does not fit',
      { availableBalance: 50 },
      { valid: true, leverage: 5, cappedByMargin: true, quantity: 2.482 },
    ],
    [
      'tighter stop -> larger notional, still capped by max leverage',
      { stopPrice: 99.8, availableBalance: 200 },
      { valid: true, leverage: 5, cappedByMargin: true },
    ],
    [
      'short side mirrors the stop geometry',
      { side: 'SHORT', stopPrice: 101 },
      { valid: true, leverage: 1, quantity: 4.032 },
    ],
    [
      'exchange bracket caps the leverage below the configured max',
      { availableBalance: 50, exchangeMaxLeverage: 2 },
      { valid: true, leverage: 2, cappedByMargin: true },
    ],
    [
      'fixed leverage keeps the chosen leverage and shrinks to fit',
      { availableBalance: 50, fixedLeverage: 2 },
      { valid: true, leverage: 2, cappedByMargin: true },
    ],
    [
      'max notional from the bracket caps the size',
      { maxNotional: 100 },
      { valid: true, quantity: 1, notional: 100 },
    ],
    ['visible depth caps the quantity', { maxQuantity: 2 }, { valid: true, quantity: 2 }],
    [
      'rejects a stop on the wrong side (long)',
      { stopPrice: 101 },
      { valid: false, reason: 'STOP_ON_WRONG_SIDE' },
    ],
    [
      'rejects a stop on the wrong side (short)',
      { side: 'SHORT', stopPrice: 99 },
      { valid: false, reason: 'STOP_ON_WRONG_SIDE' },
    ],
    [
      'rejects below min notional',
      { equity: 10, minNotional: 20 },
      { valid: false, reason: 'BELOW_MIN_NOTIONAL' },
    ],
    [
      'rejects when quantity floors to zero',
      { equity: 1, stepSize: 1 },
      { valid: false, reason: 'BELOW_MIN_QTY' },
    ],
    [
      'rejects without available balance',
      { availableBalance: 0 },
      { valid: false, reason: 'NO_AVAILABLE_BALANCE' },
    ],
    ['rejects invalid percentages', { perTradePct: 0 }, { valid: false, reason: 'INVALID_INPUT' }],
    ['rejects NaN equity', { equity: Number.NaN }, { valid: false, reason: 'INVALID_INPUT' }],
    [
      'rejects a wide stop that sits near liquidation',
      { stopPrice: 85, availableBalance: 10, maintenanceMarginRate: 0.005 },
      { valid: false, reason: 'STOP_TOO_CLOSE_TO_LIQUIDATION' },
    ],
    [
      'accepts a stop well inside liquidation',
      { availableBalance: 50, maintenanceMarginRate: 0.005 },
      { valid: true, leverage: 5 },
    ],
  ])('%s', (_name, override, expected) => {
    expect(sizePosition({ ...base, ...override })).toMatchObject(expected);
  });

  it('never loses more than the risk budget at the stressed stop', () => {
    for (const stopPrice of [99.95, 99.5, 98, 95]) {
      for (const availableBalance of [10, 100, 1_000]) {
        const result = sizePosition({ ...base, stopPrice, availableBalance });
        if (!result.valid) continue;
        expect(result.expectedLossAtStop).toBeLessThanOrEqual(result.riskBudget + 1e-9);
        expect(result.leverage).toBeLessThanOrEqual(base.maxLeverage);
        expect(
          result.marginRequired + result.notional * base.roundTripFeeFraction,
        ).toBeLessThanOrEqual(availableBalance + 1e-9);
      }
    }
  });

  it('does not inflate leverage beyond what the balance requires', () => {
    const result = sizePosition({ ...base, availableBalance: 250 });
    expect(result.leverage).toBe(2);
  });

  it('estimates liquidation on the correct side of entry', () => {
    expect(estimateLiquidationPrice('LONG', 100, 5, 0.005)).toBeLessThan(100);
    expect(estimateLiquidationPrice('SHORT', 100, 5, 0.005)).toBeGreaterThan(100);
  });
});

describe('floorToStep property (testnet N2 rounding class)', () => {
  it.each(GRID_STEPS)('an on-grid quantity is its own floor (step %s)', (step) => {
    for (const value of onGridValues(step)) {
      const floored = floorToStep(value, Number(step));
      if (floored !== value) throw new Error(`${value} step ${step} -> ${floored}`);
    }
  });
});
