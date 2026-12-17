import { describe, expect, it } from 'vitest';
import { DAY_MS } from './TrendBars';
import {
  DEFAULT_COSTS,
  ENS_1D_LO,
  ENS_1D_LS,
  HISTORY_ANCHOR_DAY,
  U12,
  candidateFingerprint,
} from './TrendEnsembleDefinition';

/**
 * The bot runs the definition frozen by the trend study v1. These pins are the same as in
 * research/backtest/trendCandidate.test.ts: a change here is a new hypothesis, not a fix.
 */
describe('frozen trend ensemble definition', () => {
  it('pins the fingerprints of ens-1d-LS and ens-1d-LO', () => {
    expect(candidateFingerprint(ENS_1D_LS)).toBe('f6ae7b1b09934df4');
    expect(candidateFingerprint(ENS_1D_LO)).toBe('a754813199ae3630');
  });

  it('keeps the readable v1 parameters', () => {
    expect(ENS_1D_LS.intervalMs).toBe(DAY_MS);
    expect(ENS_1D_LS.longOnly).toBe(false);
    expect(ENS_1D_LS.rules).toHaveLength(6);
    expect(ENS_1D_LS.sizing).toMatchObject({
      targetVol: 0.2,
      volLookbackBars: 60,
      maxGrossLeverage: 2,
      rebalanceBand: 0.25,
    });
    expect(ENS_1D_LS.costs).toEqual(DEFAULT_COSTS);
    expect(DEFAULT_COSTS).toMatchObject({ takerFeeBps: 5, slippageBps: 3 });
    expect(U12).toHaveLength(12);
    expect(HISTORY_ANCHOR_DAY).toBe('2020-01-01');
  });

  it('cannot be mutated at runtime', () => {
    expect(Object.isFrozen(ENS_1D_LS)).toBe(true);
    expect(Object.isFrozen(ENS_1D_LS.rules)).toBe(true);
    expect(Object.isFrozen(ENS_1D_LS.rules[0])).toBe(true);
    expect(Object.isFrozen(ENS_1D_LS.sizing)).toBe(true);
    expect(Object.isFrozen(ENS_1D_LS.costs)).toBe(true);
    expect(Object.isFrozen(U12)).toBe(true);
  });
});
