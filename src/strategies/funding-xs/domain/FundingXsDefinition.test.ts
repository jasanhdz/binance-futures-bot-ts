import { describe, expect, it } from 'vitest';
import { U12 } from '../../trend-ensemble/domain/TrendEnsembleDefinition';
import { FUNDING_XS_UNIVERSE, XS_7D_R1D, fundingXsFingerprint } from './FundingXsDefinition';

/**
 * `xs-7d-r1d` was frozen by the funding carry study v1. research pins the full SHA-256 of
 * the same object (`research/backtest/frozenCandidates.test.ts`); this is its prefix, the
 * `definitionHash` the bot persists. A change is a new hypothesis, never a fix.
 */
describe('frozen xs-7d-r1d', () => {
  it('keeps the fingerprint frozen by the funding carry study v1', () => {
    expect(fundingXsFingerprint()).toBe('b02b83a2e775d1fd');
  });

  it('is the readable frozen definition', () => {
    expect(XS_7D_R1D).toMatchObject({
      id: 'xs-7d-r1d',
      lookbackDays: 7,
      rebalanceEvery: 1,
      grossWeight: 1,
      fraction: 1 / 3,
      sizing: { mode: 'fixed', maxGrossLeverage: 2, rebalanceBand: 0.25 },
      costs: { takerFeeBps: 5, slippageBps: 3, slippageVolCoef: 0, fundingMultiplier: 1 },
    });
  });

  it('uses the same U12 universe as the trend study', () => {
    expect([...FUNDING_XS_UNIVERSE]).toEqual([...U12]);
  });

  it('cannot be mutated at runtime', () => {
    expect(Object.isFrozen(XS_7D_R1D)).toBe(true);
    expect(Object.isFrozen(XS_7D_R1D.universe)).toBe(true);
    expect(Object.isFrozen(XS_7D_R1D.sizing)).toBe(true);
    expect(Object.isFrozen(XS_7D_R1D.costs)).toBe(true);
  });
});
