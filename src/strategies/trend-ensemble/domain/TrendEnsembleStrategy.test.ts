import { describe, expect, it } from 'vitest';
import { DAY_MS, buildPanel } from './TrendBars';
import { TrendEnsembleStrategy } from './TrendEnsembleStrategy';
import { syntheticTrendMarket } from '../../../testing/trendEnsembleFixtures';

const FROM = Date.parse('2024-01-01T00:00:00Z');

describe('TrendEnsembleStrategy (PortfolioStrategy contract)', () => {
  const market = syntheticTrendMarket({
    symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
    fromMs: FROM,
    days: 220,
    listingDay: { SOLUSDT: 150 },
  });
  const panel = buildPanel(market.bars, DAY_MS);
  const strategy = new TrendEnsembleStrategy();

  it('identifies the frozen definition', () => {
    expect(strategy.id).toBe('TREND_ENSEMBLE');
    expect(strategy.definitionHash).toBe('f6ae7b1b09934df4');
    expect(strategy.intervalMs).toBe(DAY_MS);
  });

  it('computes one decision equal to the same bar of a series (stateful replay)', () => {
    const close = FROM + 200 * DAY_MS;
    const single = strategy.computeTargets(close, panel);
    const series = strategy.computeTargetSeries(FROM + 180 * DAY_MS, close, panel);
    expect(series).toHaveLength(21);
    expect(series.at(-1)).toEqual(single);
    expect(single.index).toBe(199);
    expect(single.asOfCloseMs).toBe(close);
  });

  it('keeps gross exposure within 2x and gives no weight before the risk window', () => {
    const series = strategy.computeTargetSeries(FROM + DAY_MS, FROM + 220 * DAY_MS, panel);
    for (const targets of series) expect(targets.grossExposure).toBeLessThanOrEqual(2 + 1e-12);
    // Fewer than 60 returns: no symbol is eligible for vol targeting.
    expect(series[30].grossExposure).toBe(0);
    // SOL lists at day 150: needs 60 more bars before it gets a weight.
    expect(series[180].weights.SOLUSDT).toBe(0);
    expect(series.some((t) => t.weights.BTCUSDT !== 0)).toBe(true);
  });

  it('refuses a decision outside the history', () => {
    expect(() => strategy.computeTargets(FROM + 400 * DAY_MS, panel)).toThrow(
      'TREND_TARGET_RANGE_OUTSIDE_HISTORY',
    );
  });
});
