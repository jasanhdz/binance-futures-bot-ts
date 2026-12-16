import { type StrategyId } from './StrategyIdentity';

export type StrategyLifecycleOwner = StrategyId | 'EXTERNAL';

export interface StrategyLifecyclePolicy {
  strategyId: StrategyLifecycleOwner;
  /** Legacy ProfitGuardian is allowed only while an owner explicitly declares it. */
  useLegacyProfitGuardian: boolean;
  useBreakEven: boolean;
  useTrailing: boolean;
  requireStopBracket: boolean;
  requireTakeProfitBracket: boolean;
  closeIfBracketFails: boolean;
  allowManualQuantityReconciliation: boolean;
}

const MICRO_BURST_RESERVED_POLICY: StrategyLifecyclePolicy = {
  strategyId: 'MICRO_BURST',
  useLegacyProfitGuardian: false,
  useBreakEven: false,
  useTrailing: false,
  requireStopBracket: true,
  requireTakeProfitBracket: false,
  closeIfBracketFails: true,
  allowManualQuantityReconciliation: false,
};

const EXTERNAL_POLICY: StrategyLifecyclePolicy = {
  strategyId: 'EXTERNAL',
  // External/manual and legacy (retired-strategy) positions keep only generic
  // protective mechanics: brackets, break-even and trailing. No strategy authority.
  useLegacyProfitGuardian: true,
  useBreakEven: true,
  useTrailing: true,
  requireStopBracket: true,
  requireTakeProfitBracket: true,
  closeIfBracketFails: true,
  allowManualQuantityReconciliation: false,
};

export function strategyLifecyclePolicy(strategyId: StrategyId): StrategyLifecyclePolicy {
  switch (strategyId) {
    case 'MICRO_BURST':
      return MICRO_BURST_RESERVED_POLICY;
    case 'TEST_PROBE':
      throw new Error('TEST_ONLY_STRATEGY_HAS_NO_RUNTIME_LIFECYCLE_POLICY');
  }
}

export function externalLifecyclePolicy(): StrategyLifecyclePolicy {
  return EXTERNAL_POLICY;
}
