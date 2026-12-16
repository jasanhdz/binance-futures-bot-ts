import { describe, expect, it } from 'vitest';
import { PositionManagerRouter } from './PositionManagerRouter';
import { createUnfrozenStrategyIdentity } from './StrategyIdentity';

const probeIdentity = createUnfrozenStrategyIdentity(
  'MICRO_BURST',
  'legacy-unfrozen',
  'test-sha',
);

describe('PositionManagerRouter', () => {
  it('routes only to the manager that owns the strategy id', async () => {
    const router = new PositionManagerRouter<{ tradeId: string }>();
    router.register({
      strategyId: 'MICRO_BURST',
      manage: (_identity, context) => ({
        tradeId: context.tradeId,
        decision: 'HOLD',
        reason: 'legacy_compatibility_hold',
        diagnostics: {},
      }),
    });

    const result = await router.route(probeIdentity, { tradeId: 'trade-1' });

    expect(result.status).toBe('ROUTED');
    if (result.status === 'ROUTED') {
      expect(result.decision.identity.strategyId).toBe('MICRO_BURST');
      expect(result.decision.tradeId).toBe('trade-1');
    }
  });

  it('requires explicit recovery when ownership has no registered manager', async () => {
    const router = new PositionManagerRouter();

    const result = await router.route(probeIdentity, {});

    expect(result).toEqual({
      status: 'RECOVERY_REQUIRED',
      strategyId: 'MICRO_BURST',
      reason: 'POSITION_MANAGER_NOT_REGISTERED',
    });
  });

  it('rejects duplicate manager ownership', () => {
    const router = new PositionManagerRouter();
    const manager = {
      strategyId: 'MICRO_BURST' as const,
      manage: () => ({
        tradeId: 'trade-1',
        decision: 'NO_ACTION' as const,
        reason: 'test',
        diagnostics: {},
      }),
    };

    router.register(manager);
    expect(() => router.register(manager)).toThrow(
      'POSITION_MANAGER_ALREADY_REGISTERED:MICRO_BURST',
    );
  });
});
