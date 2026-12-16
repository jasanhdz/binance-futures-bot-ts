import { describe, expect, it } from 'vitest';
import { analyzeShadow } from './ShadowTradeAnalyzer';
import { shadowPositionKey } from '../../src/execution/shadow/ShadowPositionKey';
import {
  type ShadowPosition,
  type ShadowTradeEvent,
} from '../../src/execution/shadow/ShadowTradingTypes';
import { TEST_PROBE } from '../../src/testing/strategyIds';
import type { StrategyId } from '../../src/strategies/StrategyIdentity';

const position = (strategyId: StrategyId): ShadowPosition => ({
  schemaVersion: 2,
  key: shadowPositionKey(strategyId, 'BTCUSDT'),
  strategyId,
  strategyVersion: 'v1',
  symbol: 'BTCUSDT',
  side: 'LONG',
  tradeId: `${strategyId}-1`,
  parentDecisionId: 'decision-1',
  decisionAtMs: 1,
  decisionReceivedAtMs: 1,
  openedAtMs: 1,
  openedReceivedAtMs: 1,
  entryDecisionPrice: 100,
  entryExecutablePrice: 101,
  entryPrice: 101,
  state: 'CLOSED',
  lastObservedAtMs: 2,
  peakPrice: 103,
  troughPrice: 99,
  mfeBps: 198,
  maeBps: 198,
  closedAtMs: 2,
  closedReceivedAtMs: 2,
  exitExecutablePrice: 102,
  exitReason: 'TARGET',
  grossBps: 99,
  netBpsByCostScenario: { cost_0: 99, cost_10: 89 },
  provenance: { strategyVersion: 'v1', codeCommitSha: 'a'.repeat(40), configHash: 'b'.repeat(64) },
});

describe('analyzeShadow', () => {
  it('keeps legitimate SHADOW metrics and exposes exclusions without claiming LIVE economics', () => {
    const market = position('MICRO_BURST');
    const report = analyzeShadow(
      [
        market,
        {
          ...market,
          tradeId: 'test',
          provenance: { ...market.provenance, origin: 'TEST' },
        } as ShadowPosition,
        {
          ...market,
          tradeId: 'unknown',
          provenance: { ...market.provenance, codeCommitSha: 'UNKNOWN' },
        },
      ],
      [],
    );
    expect(report.completedTrades).toBe(1);
    expect(report.grossBps).toEqual([99]);
    expect(report.evidenceEligibility).toMatchObject({
      rowsSeen: 3,
      eligibleRows: 1,
      excludedRows: 2,
    });
    expect(report.economicsKind).toBe('SHADOW_PROJECTION');
  });
  it('filters by strategy and preserves independent scenario metrics', () => {
    const events: ShadowTradeEvent[] = [
      {
        schemaVersion: 1,
        event: 'ENTRY_SUPPRESSED',
        eventAtMs: 3,
        strategyId: TEST_PROBE,
        symbol: 'BTCUSDT',
        state: 'OPEN_SHADOW',
        tradeId: 'TEST_PROBE-1',
      },
    ];
    const report = analyzeShadow([position(TEST_PROBE), position('MICRO_BURST')], events, {
      strategyId: TEST_PROBE,
    });
    expect(report.completedTrades).toBe(1);
    expect(report.grossBps).toEqual([99]);
    expect(report.netBpsByScenario).toEqual({ cost_0: [99], cost_10: [89] });
    expect(report.suppressionCount).toBe(1);
  });

  it('deduplicates snapshots and separates uncertainty categories', () => {
    const uncertain = {
      ...position(TEST_PROBE),
      tradeId: 'uncertain',
      state: 'DATA_UNCERTAIN' as const,
    };
    const events: ShadowTradeEvent[] = [
      {
        schemaVersion: 1,
        event: 'UNFILLED_DATA_UNCERTAIN',
        eventAtMs: 3,
        strategyId: TEST_PROBE,
        symbol: 'BTCUSDT',
        state: 'DATA_UNCERTAIN',
        parentDecisionId: 'candidate-1',
      },
      {
        schemaVersion: 1,
        event: 'UNFILLED_DATA_UNCERTAIN',
        eventAtMs: 4,
        strategyId: TEST_PROBE,
        symbol: 'BTCUSDT',
        state: 'DATA_UNCERTAIN',
        parentDecisionId: 'candidate-1',
      },
      {
        schemaVersion: 1,
        event: 'RECOVERY_BLOCKED',
        eventAtMs: 5,
        strategyId: TEST_PROBE,
        symbol: 'BTCUSDT',
        state: 'RECOVERY_BLOCKED',
      },
      {
        schemaVersion: 1,
        event: 'RECOVERY_BLOCKED',
        eventAtMs: 6,
        strategyId: TEST_PROBE,
        symbol: 'BTCUSDT',
        state: 'RECOVERY_BLOCKED',
      },
    ];
    const report = analyzeShadow([uncertain, uncertain], events, { strategyId: TEST_PROBE });
    expect(report.completedTrades).toBe(0);
    expect(report.dataUncertainTrades).toBe(1);
    expect(report.unfilledDataUncertainCandidates).toBe(1);
    expect(report.recoveryBlockedKeys).toBe(1);
    expect(report.dataUncertain).toBe(1);
  });
});
