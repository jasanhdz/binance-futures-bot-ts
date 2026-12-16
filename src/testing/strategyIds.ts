import type { StrategyId } from '../strategies/StrategyIdentity';

/**
 * A second strategy id for tests that prove per-strategy isolation (routing, paper
 * positions, analysis). Production has a single strategy, so it is not a StrategyId.
 */
export const TEST_PROBE = 'TEST_PROBE' as unknown as StrategyId;
