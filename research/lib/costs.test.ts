import { describe, expect, it } from 'vitest';
import {
  DEFAULT_COST_MODEL,
  fundingCostBps,
  grossReturnBps,
  netTradeBps,
  roundTripCostBps,
} from './costs';

describe('cost model', () => {
  it('uses VIP0 USD-M defaults', () => {
    expect(DEFAULT_COST_MODEL.takerFeeBps).toBe(5);
    expect(DEFAULT_COST_MODEL.makerFeeBps).toBe(2);
    expect(roundTripCostBps(DEFAULT_COST_MODEL, 'TAKER', 'TAKER')).toBe(12);
    expect(roundTripCostBps(DEFAULT_COST_MODEL, 'MAKER', 'TAKER')).toBe(8);
    expect(roundTripCostBps(DEFAULT_COST_MODEL, 'MAKER', 'MAKER')).toBe(4);
  });

  it('signs gross returns by side', () => {
    expect(grossReturnBps('LONG', 100, 101)).toBeCloseTo(100);
    expect(grossReturnBps('SHORT', 100, 101)).toBeCloseTo(-100);
  });

  it('charges funding only across funding timestamps', () => {
    const events = [{ timeMs: 1000, rate: 0.0001 }];
    expect(fundingCostBps('LONG', 0, 999, events)).toBe(0);
    expect(fundingCostBps('LONG', 0, 1000, events)).toBeCloseTo(1);
    expect(fundingCostBps('SHORT', 0, 2000, events)).toBeCloseTo(-1);
    expect(fundingCostBps('LONG', 1000, 2000, events)).toBe(0);
  });

  it('nets fees, slippage and funding', () => {
    const result = netTradeBps(
      { takerFeeBps: 5, makerFeeBps: 2, extraSlippageBps: 1 },
      {
        side: 'LONG',
        entryPrice: 100,
        exitPrice: 100.2,
        entryLiquidity: 'MAKER',
        exitLiquidity: 'TAKER',
        entryMs: 0,
        exitMs: 5000,
      },
      [{ timeMs: 10, rate: 0.0002 }],
    );
    expect(result.grossBps).toBeCloseTo(20);
    expect(result.feesBps).toBe(7);
    expect(result.slippageBps).toBe(1);
    expect(result.fundingBps).toBeCloseTo(2);
    expect(result.netBps).toBeCloseTo(10);
  });
});
