/**
 * The bot's pre-registered combination (H6) uses the same risk-balanced weights as the
 * monitor's informational combination (`combineRiskBalanced`): before the reallocation cost,
 * both give the same daily returns. The cost is the only (pre-registered) difference.
 */
import { describe, expect, it } from 'vitest';
import { seededRandom } from '../lib/stats';
import { combineRiskBalanced } from './candidates';
import {
  COMBO_TREND_FUNDING_V1,
  comboSeries,
} from '../../src/strategies/combo-trend-funding/domain/ComboTrendFunding';

describe('combo-trend-funding vs the monitor combination', () => {
  const random = seededRandom(3);
  const n = 200;
  const days = Array.from({ length: n + 1 }, (_, i) =>
    new Date(Date.UTC(2027, 0, 1) + i * 86_400_000).toISOString().slice(0, 10),
  );
  const trend = days.map((_, i) => ({
    dailyReturn: i === 0 ? 0 : (random() - 0.48) * 0.04 * (i > 100 ? 2 : 1),
    grossExposure: 1.2,
  }));
  const funding = days.map((_, i) => ({
    dailyReturn: i === 0 ? 0 : (random() - 0.49) * 0.015,
    grossExposure: 1,
  }));
  const asMap = (series: typeof trend) =>
    new Map(days.slice(1).map((day, i) => [day, series[i + 1].dailyReturn]));

  it('matches combineRiskBalanced exactly without the reallocation cost', () => {
    const monitor = combineRiskBalanced(asMap(trend), asMap(funding));
    const bot = comboSeries(days, trend, funding, 10_000, {
      ...COMBO_TREND_FUNDING_V1,
      rebalanceCostBps: 0,
    });
    for (const point of bot.slice(1)) expect(point.step!.dailyReturn).toBe(monitor.get(point.day));
  });

  it('only subtracts the reallocation cost with the frozen 8 bps', () => {
    const monitor = combineRiskBalanced(asMap(trend), asMap(funding));
    const bot = comboSeries(days, trend, funding, 10_000);
    for (const point of bot.slice(1)) {
      const step = point.step!;
      expect(step.grossReturn).toBe(monitor.get(point.day));
      expect(step.dailyReturn).toBeCloseTo(step.grossReturn - step.rebalanceCost, 15);
    }
    const costs = bot.slice(2).map((p) => p.step!.rebalanceCost);
    expect(Math.min(...costs)).toBeGreaterThan(0);
    expect(Math.max(...costs)).toBeLessThan(0.0005);
  });
});
