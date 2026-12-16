import { describe, expect, it, vi } from 'vitest';
import type { StrategyDecisionObservationHook } from '../observability/StrategyDecisionObservation';
import type { MarketSnapshotV1 } from '../market-data/MarketSnapshotProvider';
import { StrategyRouter } from './StrategyRouter';
import { createUnfrozenStrategyIdentity } from './StrategyIdentity';
import { TEST_PROBE } from '../testing/strategyIds';

const identity = createUnfrozenStrategyIdentity('MICRO_BURST', 'legacy-unfrozen', 'test-sha');

function observationSnapshot(): MarketSnapshotV1 {
  return {
    schemaVersion: 1,
    snapshotId: 'snapshot-before-decision',
    symbol: 'SUIUSDT',
    captureStartedAtMs: 100,
    capturedAtMs: 110,
    primary: {} as MarketSnapshotV1['primary'],
    health: 'COMPLETE',
    provenance: {} as MarketSnapshotV1['provenance'],
  };
}

describe('StrategyRouter', () => {
  it('does not evaluate an OFF strategy', async () => {
    const evaluate = vi.fn();
    const router = new StrategyRouter<{ symbol: string }>();
    router.register({ identity, mode: 'OFF', evaluate });

    const result = await router.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' });

    expect(evaluate).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      mode: 'OFF',
      symbol: 'SUIUSDT',
      decision: 'NO_TRADE',
      reason: 'strategy_off',
    });
  });

  it('preserves SHADOW mode while evaluating diagnostics', async () => {
    const router = new StrategyRouter<{ symbol: string }>();
    router.register({
      identity,
      mode: 'SHADOW',
      evaluate: ({ symbol }) => ({
        symbol,
        timestamp: 123,
        decision: 'ENTRY_INTENT',
        side: 'SHORT',
        reason: 'confirmed',
        diagnostics: { source: 'test' },
      }),
    });

    const result = await router.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' });

    expect(result.mode).toBe('SHADOW');
    expect(result.identity.strategyId).toBe('MICRO_BURST');
    expect(result.decision).toBe('ENTRY_INTENT');
  });

  it('preserves explicit intent, rejection, wait, and context-not-evaluable outcomes', async () => {
    const router = new StrategyRouter<{
      symbol: string;
      status: 'INTENT' | 'REJECTED' | 'WAIT' | 'NOT_EVALUABLE';
    }>();
    router.register({
      identity,
      mode: 'SHADOW',
      evaluate: (context) => ({
        symbol: context.symbol,
        timestamp: 123,
        decision: context.status === 'INTENT' ? 'ENTRY_INTENT' : 'NO_TRADE',
        ...(context.status === 'INTENT' ? { side: 'SHORT' as const } : {}),
        evaluationStatus: context.status,
        reason: `probe_${context.status.toLowerCase()}`,
        diagnostics: {},
      }),
    });

    for (const status of ['INTENT', 'REJECTED', 'WAIT', 'NOT_EVALUABLE'] as const) {
      const result = await router.evaluate('MICRO_BURST', { symbol: 'SUIUSDT', status });
      expect(result.evaluationStatus).toBe(status);
    }
    await expect(
      router.evaluate('MICRO_BURST', { symbol: 'SUIUSDT', status: 'INTENT' }),
    ).resolves.toMatchObject({ decision: 'ENTRY_INTENT', evaluationStatus: 'INTENT' });
  });

  it('fails closed for an unclassified contracted outcome while preserving legacy classification', async () => {
    const router = new StrategyRouter<{ symbol: string }>();
    const contract = {
      symbols: { source: 'CALLER_CONTEXT' as const },
      configuration: {
        source: 'EVALUATION_CONTEXT' as const,
        schemaVersion: 'TEST_V1',
        effectiveConfigHash: null,
        scope: 'PER_SYMBOL_POLICY' as const,
      },
      inputs: [],
      warmup: [],
      entryState: {
        kind: 'STATELESS' as const,
        schemaVersion: 1,
        recovery: 'REBUILD_FROM_CONTEXT' as const,
      },
      positionLifecycle: {
        managerStrategyId: 'MICRO_BURST' as const,
        stateSchemaVersion: 1,
        recovery: 'RESTORE_BY_PERSISTED_STRATEGY_IDENTITY' as const,
      },
    };
    router.register({
      identity,
      mode: 'SHADOW',
      contract,
      evaluate: ({ symbol }) => ({
        symbol,
        timestamp: 123,
        decision: 'NO_TRADE',
        reason: 'missing explicit readiness classification',
        diagnostics: {},
      }),
    });
    const contractedResult = await router.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' });
    expect(contractedResult.evaluationStatus).toBe('NOT_EVALUABLE');

    const legacyRouter = new StrategyRouter<{ symbol: string }>();
    legacyRouter.register({
      identity,
      mode: 'SHADOW',
      evaluate: ({ symbol }) => ({
        symbol,
        timestamp: 123,
        decision: 'NO_TRADE',
        reason: 'legacy rejection',
        diagnostics: {},
      }),
    });
    const legacyResult = await legacyRouter.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' });
    expect(legacyResult.evaluationStatus).toBe('REJECTED');
  });

  it('rejects a declared position-manager owner that differs from the strategy identity', () => {
    const router = new StrategyRouter();
    expect(() =>
      router.register({
        identity,
        mode: 'SHADOW',
        contract: {
          symbols: { source: 'CALLER_CONTEXT' },
          configuration: {
            source: 'EVALUATION_CONTEXT',
            schemaVersion: 'TEST_V1',
            effectiveConfigHash: null,
            scope: 'PER_SYMBOL_POLICY',
          },
          inputs: [],
          warmup: [],
          entryState: { kind: 'STATELESS', schemaVersion: 1, recovery: 'REBUILD_FROM_CONTEXT' },
          positionLifecycle: {
            managerStrategyId: TEST_PROBE,
            stateSchemaVersion: 1,
            recovery: 'RESTORE_BY_PERSISTED_STRATEGY_IDENTITY',
          },
        },
        evaluate: () => ({
          symbol: 'SUIUSDT',
          timestamp: 1,
          decision: 'NO_TRADE',
          reason: 'not-evaluated',
          diagnostics: {},
        }),
      }),
    ).toThrow('STRATEGY_CONTRACT_POSITION_OWNER_MISMATCH:MICRO_BURST');
  });

  it('rejects duplicate strategy ownership', () => {
    const router = new StrategyRouter();
    const strategy = {
      identity,
      mode: 'OFF' as const,
      evaluate: () => ({
        symbol: 'SUIUSDT',
        timestamp: 1,
        decision: 'NO_TRADE' as const,
        reason: 'off',
        diagnostics: {},
      }),
    };

    router.register(strategy);
    expect(() => router.register(strategy)).toThrow('STRATEGY_ALREADY_REGISTERED:MICRO_BURST');
  });

  it('rejects an entry intent without a side', async () => {
    const router = new StrategyRouter();
    router.register({
      identity,
      mode: 'LIVE',
      evaluate: () => ({
        symbol: 'SUIUSDT',
        timestamp: 1,
        decision: 'ENTRY_INTENT',
        reason: 'invalid',
        diagnostics: {},
      }),
    });

    await expect(router.evaluate('MICRO_BURST', {})).rejects.toThrow(
      'STRATEGY_ENTRY_INTENT_MISSING_SIDE',
    );
  });

  it('captures before evaluation and persists the exact returned envelope', async () => {
    const events: string[] = [];
    const afterEvaluation = vi.fn(async (_snapshot, envelope) => {
      events.push('persist');
      expect(envelope.decision).toBe('ENTRY_INTENT');
      expect(envelope.side).toBe('SHORT');
    });
    const hook: StrategyDecisionObservationHook<{ symbol: string }> = {
      beforeEvaluation: async () => {
        events.push('capture');
        return observationSnapshot();
      },
      afterEvaluation,
    };
    const router = new StrategyRouter(hook);
    router.register({
      identity,
      mode: 'SHADOW',
      evaluate: ({ symbol }) => {
        events.push('evaluate');
        return {
          symbol,
          timestamp: 123,
          decision: 'ENTRY_INTENT',
          side: 'SHORT',
          reason: 'same-decision',
          confidence: 0.91,
          diagnostics: { source: 'parity' },
        };
      },
    });

    const result = await router.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' });

    expect(events).toEqual(['capture', 'evaluate', 'persist']);
    expect(afterEvaluation).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      decision: 'ENTRY_INTENT',
      side: 'SHORT',
      reason: 'same-decision',
      confidence: 0.91,
      diagnostics: { source: 'parity' },
    });
  });

  it('returns the same strategy decision with observation OFF or ON', async () => {
    const strategy = {
      identity,
      mode: 'SHADOW' as const,
      evaluate: ({ symbol }: { symbol: string }) => ({
        symbol,
        timestamp: 123,
        decision: 'ENTRY_INTENT' as const,
        side: 'SHORT' as const,
        reason: 'parity',
        confidence: 0.77,
        diagnostics: { deterministic: true },
      }),
    };
    const withoutObservation = new StrategyRouter<{ symbol: string }>();
    withoutObservation.register(strategy);

    const hook: StrategyDecisionObservationHook<{ symbol: string }> = {
      beforeEvaluation: async () => observationSnapshot(),
      afterEvaluation: async () => undefined,
    };
    const withObservation = new StrategyRouter<{ symbol: string }>(hook);
    withObservation.register(strategy);

    const baseline = await withoutObservation.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' });
    const observed = await withObservation.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' });

    expect(observed).toEqual(baseline);
  });

  it('fails open when capture or persistence fails', async () => {
    const captureFailure: StrategyDecisionObservationHook<{ symbol: string }> = {
      beforeEvaluation: async () => {
        throw new Error('snapshot unavailable');
      },
      afterEvaluation: async () => {
        throw new Error('must not be called');
      },
    };
    const router = new StrategyRouter(captureFailure);
    router.register({
      identity,
      mode: 'SHADOW',
      evaluate: ({ symbol }) => ({
        symbol,
        timestamp: 123,
        decision: 'NO_TRADE',
        reason: 'safe',
        diagnostics: {},
      }),
    });
    await expect(router.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' })).resolves.toMatchObject({
      decision: 'NO_TRADE',
      reason: 'safe',
    });

    const persistenceFailure: StrategyDecisionObservationHook<{ symbol: string }> = {
      beforeEvaluation: async () => observationSnapshot(),
      afterEvaluation: async () => {
        throw new Error('disk unavailable');
      },
    };
    const secondRouter = new StrategyRouter(persistenceFailure);
    secondRouter.register({
      identity,
      mode: 'SHADOW',
      evaluate: ({ symbol }) => ({
        symbol,
        timestamp: 123,
        decision: 'NO_TRADE',
        reason: 'safe',
        diagnostics: {},
      }),
    });
    await expect(
      secondRouter.evaluate('MICRO_BURST', { symbol: 'SUIUSDT' }),
    ).resolves.toMatchObject({ decision: 'NO_TRADE', reason: 'safe' });
  });
});
