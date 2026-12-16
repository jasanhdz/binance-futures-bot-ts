import {
  type ShadowPosition,
  type ShadowTradeEvent,
} from '../../src/execution/shadow/ShadowTradingTypes';
import { classifyEvidence, summarizeEvidence } from './EvidenceEligibility';

export interface ShadowResearchReport {
  evidenceEligibility: ReturnType<typeof summarizeEvidence>;
  economicsKind: 'SHADOW_PROJECTION';
  strategyId?: string;
  symbol?: string;
  completedTrades: number;
  openTrades: number;
  longCount: number;
  shortCount: number;
  grossBps: number[];
  netBpsByScenario: Record<string, number[]>;
  mfeBps: number[];
  maeBps: number[];
  exitReasons: Record<string, number>;
  suppressionCount: number;
  dataUncertainTrades: number;
  unfilledDataUncertainCandidates: number;
  recoveryBlockedKeys: number;
  /** Compatibility alias for consumers that used the old aggregate field. */
  dataUncertain: number;
  recoveryBlocked: number;
}

export function analyzeShadow(
  positions: ShadowPosition[],
  events: ShadowTradeEvent[],
  filter: { strategyId?: string; symbol?: string } = {},
): ShadowResearchReport {
  const latestByTradeId = new Map(positions.map((position) => [position.tradeId, position]));
  const selected = [...latestByTradeId.values()].filter(
    (p) =>
      (!filter.strategyId || p.strategyId === filter.strategyId) &&
      (!filter.symbol || p.symbol === filter.symbol),
  );
  const relevantEvents = events.filter(
    (e) =>
      (!filter.strategyId || e.strategyId === filter.strategyId) &&
      (!filter.symbol || e.symbol === filter.symbol),
  );
  const eligible = selected.filter((p) => classifyEvidence(p).researchEligible);
  const completed = eligible.filter((p) => p.state === 'CLOSED');
  const net: Record<string, number[]> = {};
  for (const position of completed)
    for (const [scenario, bps] of Object.entries(position.netBpsByCostScenario ?? {}))
      (net[scenario] ??= []).push(bps);
  return {
    ...filter,
    evidenceEligibility: summarizeEvidence(selected),
    economicsKind: 'SHADOW_PROJECTION',
    completedTrades: completed.length,
    openTrades: selected.filter((p) => p.state !== 'CLOSED').length,
    longCount: selected.filter((p) => p.side === 'LONG').length,
    shortCount: selected.filter((p) => p.side === 'SHORT').length,
    grossBps: completed.flatMap((p) => (p.grossBps === undefined ? [] : [p.grossBps])),
    netBpsByScenario: net,
    mfeBps: eligible.map((p) => p.mfeBps),
    maeBps: eligible.map((p) => p.maeBps),
    exitReasons: count(completed.map((p) => p.exitReason).filter((x): x is string => Boolean(x))),
    suppressionCount: uniqueEventCount(relevantEvents, 'ENTRY_SUPPRESSED'),
    dataUncertainTrades: selected.filter((p) => p.state === 'DATA_UNCERTAIN').length,
    unfilledDataUncertainCandidates: uniqueEventCount(relevantEvents, 'UNFILLED_DATA_UNCERTAIN'),
    recoveryBlockedKeys: uniqueEventCount(relevantEvents, 'RECOVERY_BLOCKED'),
    dataUncertain: selected.filter((p) => p.state === 'DATA_UNCERTAIN').length,
    recoveryBlocked: selected.filter((p) => p.state === 'RECOVERY_BLOCKED').length,
  };
}

function uniqueEventCount(events: ShadowTradeEvent[], event: ShadowTradeEvent['event']): number {
  return new Set(
    events
      .filter((candidate) => candidate.event === event)
      .map(
        (candidate) =>
          candidate.tradeId ??
          candidate.parentDecisionId ??
          `${candidate.strategyId}:${candidate.symbol}`,
      ),
  ).size;
}

function count(values: string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((out, value) => {
    out[value] = (out[value] ?? 0) + 1;
    return out;
  }, {});
}
