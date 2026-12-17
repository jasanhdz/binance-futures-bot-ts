import { describe, expect, it, vi } from 'vitest';
import { temporalFixture, TEST_SNAPSHOT_AT_MS as now } from '../domain/MicroBurst.test-support';
import { MicroBurstStrategy, type MicroBurstStrategyContext } from '../domain/MicroBurstStrategy';
import { createMicroBurstIdentity } from '../domain/MicroBurstIdentity';
import { StrategyRouter } from '../../StrategyRouter';
import {
  DecisionBlackBoxPolicy,
  type DecisionBlackBoxMode,
} from '../../../observability/DecisionBlackBoxPolicy';
import {
  createMicroBurstBlackBoxObservation,
  MARKET_SNAPSHOT_NOT_PERSISTED,
} from './MicroBurstBlackBoxObservation';

const commit = 'a'.repeat(40);

function harness(mode?: DecisionBlackBoxMode, fullReplayFor = ['ENTRY_INTENT'] as const) {
  const records: any[] = [];
  const snapshots: any[] = [];
  const policy = mode
    ? new DecisionBlackBoxPolicy(
        { mode, holdSampleRate: 1, fullReplayFor, summaryIntervalMs: 0 },
        { now: () => now },
      )
    : undefined;
  const observer = createMicroBurstBlackBoxObservation({
    clock: { now: () => now },
    candles: {} as any,
    orderBookFor: vi.fn(),
    aggTradeFor: vi.fn(),
    marketSnapshotSink: {
      append: async (snapshot) => {
        snapshots.push(snapshot);
        return { snapshotId: snapshot.snapshotId, stored: true, contentHash: 'synthetic' };
      },
    },
    decisionSink: { append: async (record) => void records.push(record) },
    policy,
  });
  const router = new StrategyRouter<MicroBurstStrategyContext>(observer);
  router.register(
    new MicroBurstStrategy(createMicroBurstIdentity(commit, 'b'.repeat(64)), 'SHADOW'),
  );
  return { records, snapshots, observer, router };
}

/** A context rejected at the first common guard (invalid data quality). */
function earlyFilterContext(): MicroBurstStrategyContext {
  const ctx = temporalFixture();
  return { ...ctx, dataQuality: { ...ctx.dataQuality, contextValid: false } };
}

describe('MicroBurstBlackBoxObservation persistence policy', () => {
  it('actionable skips early-filter decisions without touching any sink', async () => {
    const { records, snapshots, observer, router } = harness('actionable');
    const result = await router.evaluate('MICRO_BURST', earlyFilterContext());
    expect(result.decision).toBe('NO_TRADE');
    expect(result.diagnostics.exactInputObservation).toBe('POLICY_SKIPPED');
    await router.closeObservation();
    expect(records).toHaveLength(0);
    expect(snapshots).toHaveLength(0);
    expect(observer.observationHealth!()).toMatchObject({ policySkipped: 1, accepted: 0 });
  });

  it('actionable keeps an entry intent with full replay and a market snapshot', async () => {
    const { records, snapshots, router } = harness('actionable');
    const result = await router.evaluate('MICRO_BURST', temporalFixture());
    expect(result.decision).toBe('ENTRY_INTENT');
    await router.closeObservation();
    expect(snapshots).toHaveLength(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ evidenceLevel: 'FULL_REPLAY', marketSnapshotStored: true });
    expect(records[0].diagnostics.blackBoxClass).toBe('ENTRY_INTENT');
    expect(records[0].diagnostics.strategyInputReplay.schema).toBe('MICRO_EXACT_INPUT');
  });

  it('a compact class is persisted without replay or market snapshot', async () => {
    const { records, snapshots, router } = harness('sampled', [] as never);
    await router.evaluate('MICRO_BURST', earlyFilterContext());
    await router.closeObservation();
    expect(snapshots).toHaveLength(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      evidenceLevel: 'COMPACT',
      marketSnapshotStored: false,
      marketSnapshotContentHash: MARKET_SNAPSHOT_NOT_PERSISTED,
    });
    expect(records[0].diagnostics.strategyInputReplay).toBeUndefined();
    expect(records[0].diagnostics.strategyInputReplayOmitted).toBe('BLACKBOX_POLICY_COMPACT');
    expect(records[0].diagnostics.blackBoxClass).toBe('EARLY_FILTER');
  });

  it('off skips the input copy and persists nothing', async () => {
    const { records, snapshots, router } = harness('off');
    const result = await router.evaluate('MICRO_BURST', temporalFixture());
    expect(result.decision).toBe('ENTRY_INTENT');
    await router.evaluate('MICRO_BURST', earlyFilterContext());
    await router.closeObservation();
    expect(records).toHaveLength(0);
    expect(snapshots).toHaveLength(0);
  });

  it('without a policy every decision keeps full replay (research default)', async () => {
    const { records, snapshots, router } = harness();
    await router.evaluate('MICRO_BURST', earlyFilterContext());
    await router.closeObservation();
    expect(records).toHaveLength(1);
    expect(snapshots).toHaveLength(1);
    expect(records[0].evidenceLevel).toBe('FULL_REPLAY');
  });
});
