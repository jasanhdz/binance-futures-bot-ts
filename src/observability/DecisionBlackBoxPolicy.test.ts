import { describe, expect, it, vi } from 'vitest';
import type { StrategyDecisionEnvelope } from '../strategies/StrategyDecision';
import {
  classifyDecision,
  DecisionBlackBoxPolicy,
  type DecisionBlackBoxPolicyConfig,
} from './DecisionBlackBoxPolicy';

function envelope(overrides: Partial<StrategyDecisionEnvelope> = {}): StrategyDecisionEnvelope {
  return {
    identity: {
      strategyId: 'MICRO_BURST',
      strategyVersion: 'MICRO',
      codeCommitSha: 'a'.repeat(40),
    },
    mode: 'SHADOW',
    symbol: 'BTCUSDT',
    timestamp: 1,
    decision: 'NO_TRADE',
    evaluationStatus: 'REJECTED',
    reason: 'REACTION_NO_QUALIFIED_SIDE',
    diagnostics: {},
    ...overrides,
  } as StrategyDecisionEnvelope;
}

const sides = (long: string[], short: string[] = ['LEVEL_SELECTION']) => ({
  sides: { LONG: { stagesVisited: long }, SHORT: { stagesVisited: short } },
});

const config = (overrides: Partial<DecisionBlackBoxPolicyConfig> = {}) => ({
  mode: 'actionable' as const,
  holdSampleRate: 0,
  fullReplayFor: ['ENTRY_INTENT', 'FINAL_VALIDATION', 'REJECTED_AT_EXECUTION'] as const,
  summaryIntervalMs: 300_000,
  ...overrides,
});

describe('classifyDecision', () => {
  it('maps micro decisions to black-box classes', () => {
    expect(classifyDecision(envelope({ decision: 'ENTRY_INTENT' }))).toBe('ENTRY_INTENT');
    expect(
      classifyDecision(
        envelope({ diagnostics: { postAuditAdmissionRejected: true, evaluatedDecision: 'X' } }),
      ),
    ).toBe('REJECTED_AT_EXECUTION');
    expect(classifyDecision(envelope({ reason: 'REQUIRED_DECISION_AUDIT_FAILED' }))).toBe(
      'REJECTED_AT_EXECUTION',
    );
    expect(classifyDecision(envelope({ diagnostics: { evaluationError: 'boom' } }))).toBe(
      'EVALUATION_ERROR',
    );
    expect(
      classifyDecision(
        envelope({
          diagnostics: sides(['LEVEL_SELECTION', 'BTC_CONFLICT', 'NET_ROOM_AND_REWARD_RISK']),
        }),
      ),
    ).toBe('FINAL_VALIDATION');
    expect(
      classifyDecision(envelope({ diagnostics: sides(['LEVEL_SELECTION'], ['BTC_CONFLICT']) })),
    ).toBe('LATE_STAGE_REJECT');
    // A later candidate attempt that reached the final stage also counts.
    expect(
      classifyDecision(
        envelope({
          diagnostics: {
            sides: {
              LONG: {
                stagesVisited: ['LEVEL_SELECTION'],
                candidatesVisited: [{ stagesVisited: ['NET_ROOM_AND_REWARD_RISK'] }],
              },
            },
          },
        }),
      ),
    ).toBe('FINAL_VALIDATION');
    expect(
      classifyDecision(envelope({ diagnostics: sides(['LEVEL_SELECTION', 'DEFENSE_PROXIMITY']) })),
    ).toBe('EARLY_FILTER');
    expect(
      classifyDecision(
        envelope({ reason: 'REACTION_CONTEXT_INVALID', evaluationStatus: 'NOT_EVALUABLE' }),
      ),
    ).toBe('EARLY_FILTER');
  });
});

describe('DecisionBlackBoxPolicy', () => {
  const now = () => 0;
  const early = envelope({ diagnostics: sides(['LEVEL_SELECTION']) });
  const late = envelope({ diagnostics: sides(['BTC_CONFLICT']) });
  const final = envelope({ diagnostics: sides(['NET_ROOM_AND_REWARD_RISK']) });
  const intent = envelope({ decision: 'ENTRY_INTENT', evaluationStatus: 'INTENT' });

  it('actionable drops early filters and keeps full replay only for the configured classes', () => {
    const policy = new DecisionBlackBoxPolicy(config(), { now });
    expect(policy.select(early)).toEqual({ persist: false, decisionClass: 'EARLY_FILTER' });
    expect(policy.select(late)).toEqual({
      persist: true,
      decisionClass: 'LATE_STAGE_REJECT',
      evidenceLevel: 'COMPACT',
    });
    expect(policy.select(final)).toMatchObject({ persist: true, evidenceLevel: 'FULL_REPLAY' });
    expect(policy.select(intent)).toMatchObject({ persist: true, evidenceLevel: 'FULL_REPLAY' });
  });

  it('off persists nothing and full persists everything with full replay', () => {
    const off = new DecisionBlackBoxPolicy(config({ mode: 'off' }), { now });
    expect([early, late, final, intent].map((d) => off.select(d).persist)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    const full = new DecisionBlackBoxPolicy(config({ mode: 'full', fullReplayFor: [] }), { now });
    for (const decision of [early, late, final, intent])
      expect(full.select(decision)).toMatchObject({ persist: true, evidenceLevel: 'FULL_REPLAY' });
  });

  it('sampled keeps the configured fraction of early filters as compact records', () => {
    const draws = [0.05, 0.5, 0.09, 0.99];
    const policy = new DecisionBlackBoxPolicy(config({ mode: 'sampled', holdSampleRate: 0.1 }), {
      now,
      random: () => draws.shift()!,
    });
    const kept = [early, early, early, early].map((d) => policy.select(d));
    expect(kept.map((s) => s.persist)).toEqual([true, false, true, false]);
    expect(kept[0]).toMatchObject({ evidenceLevel: 'COMPACT', decisionClass: 'EARLY_FILTER' });
    // Actionable decisions never depend on the draw.
    expect(policy.select(intent)).toMatchObject({ persist: true, evidenceLevel: 'FULL_REPLAY' });
  });

  it('sampled with rate 0 behaves like actionable without drawing', () => {
    const random = vi.fn(() => 0);
    const policy = new DecisionBlackBoxPolicy(config({ mode: 'sampled' }), { now, random });
    expect(policy.select(early).persist).toBe(false);
    expect(random).not.toHaveBeenCalled();
  });

  it('emits one per-symbol counter line per interval and resets the window', () => {
    let clock = 1_000;
    const info = vi.fn();
    const policy = new DecisionBlackBoxPolicy(config({ summaryIntervalMs: 60_000 }), {
      now: () => clock,
      logger: { info },
    });
    policy.select(early);
    policy.select(early);
    policy.select({ ...intent, symbol: 'ETHUSDT' });
    expect(info).not.toHaveBeenCalled();
    clock += 60_000;
    policy.select(late);
    expect(info).toHaveBeenCalledTimes(1);
    const [message, context] = info.mock.calls[0];
    expect(message).toBe('decision_blackbox_summary');
    expect(context).toMatchObject({
      mode: 'actionable',
      windowMs: 60_000,
      bySymbol: {
        BTCUSDT: {
          evaluated: 3,
          persisted: 1,
          fullReplay: 0,
          byClass: { EARLY_FILTER: 2, LATE_STAGE_REJECT: 1 },
          byReason: { REACTION_NO_QUALIFIED_SIDE: 3 },
        },
        ETHUSDT: { evaluated: 1, persisted: 1, fullReplay: 1, byClass: { ENTRY_INTENT: 1 } },
      },
    });
    clock += 1;
    policy.select(early);
    policy.flushSummary();
    expect(info).toHaveBeenCalledTimes(2);
    expect(info.mock.calls[1][1].bySymbol).toEqual({
      BTCUSDT: expect.objectContaining({ evaluated: 1 }),
    });
    policy.flushSummary();
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('bounds the per-symbol reason map', () => {
    let clock = 0;
    const info = vi.fn();
    const policy = new DecisionBlackBoxPolicy(config({ summaryIntervalMs: 1_000 }), {
      now: () => clock,
      logger: { info },
    });
    for (let index = 0; index < 100; index++) policy.select({ ...early, reason: `R${index}` });
    clock = 1_000;
    policy.flushSummary();
    const byReason = info.mock.calls[0][1].bySymbol.BTCUSDT.byReason;
    expect(Object.keys(byReason)).toHaveLength(33);
    expect(byReason.OTHER).toBe(68);
  });

  it('rejects an invalid sample rate', () => {
    expect(() => new DecisionBlackBoxPolicy(config({ holdSampleRate: 2 }), { now })).toThrow(
      'DECISION_BLACKBOX_INVALID_SAMPLE_RATE',
    );
  });
});
