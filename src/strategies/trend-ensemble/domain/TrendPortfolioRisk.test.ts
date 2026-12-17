import { describe, expect, it } from 'vitest';
import {
  bookEquity,
  dailyVolatility,
  emergencyStopTrigger,
  evaluatePortfolioRisk,
  liquidationDistance,
  marginSufficient,
} from './TrendPortfolioRisk';

const limits = { maxDrawdownPct: 0.25, dailyLossStopPct: 0.05 };

describe('portfolio risk', () => {
  it('measures the book on the allocated capital plus the account PnL since the start', () => {
    expect(bookEquity(1_000, 15_000, 14_900)).toBe(900);
    expect(bookEquity(1_000, 15_000, 15_250)).toBe(1_250);
  });

  it.each([
    { name: 'healthy', equity: 1_000, peak: 1_000, day: 1_000, kill: false, daily: false },
    {
      name: 'drawdown below the limit',
      equity: 760,
      peak: 1_000,
      day: 770,
      kill: false,
      daily: false,
    },
    { name: 'drawdown at the limit', equity: 750, peak: 1_000, day: 760, kill: true, daily: false },
    { name: 'daily loss stop', equity: 940, peak: 1_000, day: 1_000, kill: false, daily: true },
    { name: 'non-positive equity', equity: 0, peak: 1_000, day: 100, kill: true, daily: true },
    { name: 'new peak', equity: 1_200, peak: 1_000, day: 1_100, kill: false, daily: false },
  ])('$name', ({ equity, peak, day, kill, daily }) => {
    const view = evaluatePortfolioRisk({ equity, peakEquity: peak, dayStartEquity: day, limits });
    expect(view.killSwitch).toBe(kill);
    expect(view.dailyLossStop).toBe(daily);
    expect(view.peakEquity).toBe(Math.max(peak, equity));
  });

  it('checks isolated margin of the opening legs with a buffer', () => {
    expect(
      marginSufficient({ openingNotional: 2_000, leverage: 2, availableBalance: 1_100 }),
    ).toEqual({
      required: 1_050,
      sufficient: true,
    });
    expect(
      marginSufficient({ openingNotional: 2_000, leverage: 2, availableBalance: 1_000 }).sufficient,
    ).toBe(false);
  });

  it('measures liquidation distance', () => {
    expect(liquidationDistance(100, 50)).toBe(0.5);
    expect(liquidationDistance(100, 140)).toBeCloseTo(0.4, 12);
    expect(liquidationDistance(100, null)).toBeNull();
    expect(liquidationDistance(100, 0)).toBeNull();
  });

  it('computes the daily volatility of the last N returns', () => {
    const closes = [100, 101, 99, 102, 100];
    const vol = dailyVolatility(closes, 4)!;
    const returns = [0.01, 99 / 101 - 1, 102 / 99 - 1, 100 / 102 - 1];
    const mean = returns.reduce((a, b) => a + b, 0) / 4;
    const expected = Math.sqrt(returns.reduce((a, r) => a + (r - mean) ** 2, 0) / 3);
    expect(vol).toBeCloseTo(expected, 12);
    expect(dailyVolatility(closes, 10)).toBeNull();
  });

  it('places the emergency stop k daily vols on the losing side', () => {
    expect(
      emergencyStopTrigger({ quantity: 1, markPrice: 100, dailyVol: 0.03, multiple: 4 }),
    ).toBeCloseTo(88, 9);
    expect(
      emergencyStopTrigger({ quantity: -1, markPrice: 100, dailyVol: 0.03, multiple: 4 }),
    ).toBeCloseTo(112, 9);
    expect(
      emergencyStopTrigger({ quantity: 1, markPrice: 100, dailyVol: 0.5, multiple: 4 }),
    ).toBeCloseTo(10, 9);
    expect(
      emergencyStopTrigger({ quantity: 1, markPrice: 100, dailyVol: null, multiple: 4 }),
    ).toBeNull();
    expect(
      emergencyStopTrigger({ quantity: 0, markPrice: 100, dailyVol: 0.03, multiple: 4 }),
    ).toBeNull();
    expect(
      emergencyStopTrigger({ quantity: 1, markPrice: 100, dailyVol: 0.03, multiple: 0 }),
    ).toBeNull();
  });
});
