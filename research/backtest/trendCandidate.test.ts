import { describe, expect, it } from 'vitest';
import { DAY_MS } from './bars';
import { DEFAULT_COSTS } from './engine';
import { ENS_1D_LO, ENS_1D_LS, candidateFingerprint, trendV1Sizing } from './trendCandidate';

describe('frozen trend candidate', () => {
  it('keeps the exact v1 definition of ens-1d-LS', () => {
    expect(ENS_1D_LS.id).toBe('ens-1d-LS');
    expect(ENS_1D_LS.intervalMs).toBe(DAY_MS);
    expect(ENS_1D_LS.longOnly).toBe(false);
    expect(ENS_1D_LS.rules).toEqual([
      { kind: 'tsmom', lookback: 20 },
      { kind: 'tsmom', lookback: 60 },
      { kind: 'tsmom', lookback: 120 },
      { kind: 'donchian', entry: 20, exit: 10 },
      { kind: 'donchian', entry: 55, exit: 20 },
      { kind: 'ema', fast: 20, slow: 100 },
    ]);
    expect(ENS_1D_LS.sizing).toEqual({
      mode: 'volTarget',
      targetVol: 0.2,
      volLookbackBars: 60,
      covarianceEveryBars: 1,
      portfolioScaling: true,
      maxGrossLeverage: 2,
      rebalanceBand: 0.25,
    });
    expect(ENS_1D_LS.costs).toEqual({ ...DEFAULT_COSTS });
    expect(ENS_1D_LS.costs).toMatchObject({ takerFeeBps: 5, slippageBps: 3 });
  });

  it('pins the fingerprints (any parameter change must fail here)', () => {
    expect(candidateFingerprint(ENS_1D_LS)).toBe('f6ae7b1b09934df4');
    expect(candidateFingerprint(ENS_1D_LO)).toBe('a754813199ae3630');
  });

  it('scales the sizing windows with the bar interval', () => {
    expect(trendV1Sizing(DAY_MS / 6)).toMatchObject({
      volLookbackBars: 360,
      covarianceEveryBars: 6,
    });
  });
});
