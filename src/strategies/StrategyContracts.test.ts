import { describe, expect, it } from 'vitest';
import { StrategyRiskLedger } from '../risk/StrategyRiskLedger';
import { defaultStrategyExecutionAuthority, type RiskLedgerContract } from './StrategyContracts';
import { type StrategyIdentity } from './StrategyIdentity';
import { TEST_PROBE } from '../testing/strategyIds';

describe('StrategyContracts', () => {
  it('adapts the existing live-authority predicate without changing its semantics', () => {
    const identity: StrategyIdentity = {
      strategyId: TEST_PROBE,
      strategyVersion: 'v1',
      freezeState: 'FROZEN_LIVE',
      strategyHash: `sha256:${'a'.repeat(64)}`,
      configHash: `sha256:${'b'.repeat(64)}`,
      codeCommitSha: 'commit',
    };

    expect(defaultStrategyExecutionAuthority(identity, 'LIVE')).toBe(true);
    expect(defaultStrategyExecutionAuthority(identity, 'SHADOW')).toBe(false);
  });

  it('exposes the existing risk ledger through a strategy-neutral contract', () => {
    const ledger: RiskLedgerContract = new StrategyRiskLedger();
    expect(ledger.snapshot('MICRO_BURST').consecutiveLosses).toBe(0);
    expect(ledger.recordOpen('MICRO_BURST', 100).tradesToday).toBe(1);
  });
});
