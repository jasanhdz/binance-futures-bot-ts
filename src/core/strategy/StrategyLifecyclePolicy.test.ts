import { describe, expect, it } from 'vitest';
import { externalLifecyclePolicy, strategyLifecyclePolicy } from './StrategyLifecyclePolicy';

describe('StrategyLifecyclePolicy', () => {
  it('keeps external positions protective without assigning strategy authority', () => {
    expect(externalLifecyclePolicy()).toEqual({
      strategyId: 'EXTERNAL',
      useLegacyProfitGuardian: true,
      useBreakEven: true,
      useTrailing: true,
      requireStopBracket: true,
      requireTakeProfitBracket: true,
      closeIfBracketFails: true,
      allowManualQuantityReconciliation: false,
    });
  });

  it('keeps owned strategies on their explicit lifecycle identities', () => {
    expect(strategyLifecyclePolicy('MICRO_BURST').strategyId).toBe('MICRO_BURST');
    expect(strategyLifecyclePolicy('MICRO_BURST').useLegacyProfitGuardian).toBe(false);
    expect(() => strategyLifecyclePolicy('TEST_PROBE')).toThrow(
      'TEST_ONLY_STRATEGY_HAS_NO_RUNTIME_LIFECYCLE_POLICY',
    );
  });
});
