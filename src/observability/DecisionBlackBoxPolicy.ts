import type { StrategyDecisionEnvelope } from '../strategies/StrategyDecision';

/**
 * Persistence policy of the decision black box (YAML `observability.decision_blackbox`).
 *
 * The policy runs BEFORE any evidence object is built: a decision that is not persisted is
 * never deep-copied, enriched, hashed or serialized. It is observational only and never
 * changes a strategy decision.
 */
export type DecisionBlackBoxMode = 'off' | 'actionable' | 'sampled' | 'full';

/**
 * Classes derived from the micro-burst decision envelope (see `classifyDecision`).
 * Everything except EARLY_FILTER is "actionable".
 */
export const DECISION_BLACKBOX_CLASSES = [
  'ENTRY_INTENT',
  'REJECTED_AT_EXECUTION',
  'FINAL_VALIDATION',
  'LATE_STAGE_REJECT',
  'EVALUATION_ERROR',
  'EARLY_FILTER',
] as const;
export type DecisionBlackBoxClass = (typeof DECISION_BLACKBOX_CLASSES)[number];

/** Strategy stages that, once reached by a side, make a NO_TRADE a near miss. */
const FINAL_VALIDATION_STAGE = 'NET_ROOM_AND_REWARD_RISK';
const LATE_STAGE = 'BTC_CONFLICT';

export interface DecisionBlackBoxPolicyConfig {
  mode: DecisionBlackBoxMode;
  /** Fraction (0..1) of EARLY_FILTER decisions kept as COMPACT records when mode=sampled. */
  holdSampleRate: number;
  /** Classes persisted with FULL_REPLAY evidence and a market snapshot. */
  fullReplayFor: readonly DecisionBlackBoxClass[];
  /** Per-symbol counter line interval; 0 disables it. */
  summaryIntervalMs: number;
}

export type DecisionBlackBoxSelection =
  | { persist: false; decisionClass: DecisionBlackBoxClass }
  | {
      persist: true;
      decisionClass: DecisionBlackBoxClass;
      evidenceLevel: 'FULL_REPLAY' | 'COMPACT';
    };

export interface DecisionBlackBoxSummaryLogger {
  info(message: string, context?: Record<string, unknown>): void;
}

interface SymbolCounters {
  evaluated: number;
  persisted: number;
  fullReplay: number;
  byClass: Partial<Record<DecisionBlackBoxClass, number>>;
  byReason: Map<string, number>;
}

/** Bounded per symbol: reasons are strategy constants, but a cap guards against drift. */
const MAX_REASONS_PER_SYMBOL = 32;
const OTHER_REASON = 'OTHER';

/**
 * Classifies a decision from fields the strategy already produces:
 * - ENTRY_INTENT: `decision === 'ENTRY_INTENT'`.
 * - REJECTED_AT_EXECUTION: an intent rejected between strategy and execution
 *   (`diagnostics.postAuditAdmissionRejected`, `evaluatedDecision: 'ENTRY_INTENT'` or a failed
 *   required audit).
 * - EVALUATION_ERROR: `diagnostics.evaluationError` is present.
 * - FINAL_VALIDATION: a side passed every market filter and failed only the final
 *   net-room / reward-risk economics (`stagesVisited` includes NET_ROOM_AND_REWARD_RISK).
 * - LATE_STAGE_REJECT: a side passed level, proximity, direction/trigger and defense checks
 *   (`stagesVisited` includes BTC_CONFLICT) and failed later.
 * - EARLY_FILTER: everything else (invalid context, no level, not near level, no trigger...).
 */
export function classifyDecision(decision: StrategyDecisionEnvelope): DecisionBlackBoxClass {
  const diagnostics = decision.diagnostics ?? {};
  if (decision.decision === 'ENTRY_INTENT') return 'ENTRY_INTENT';
  if (
    diagnostics.postAuditAdmissionRejected === true ||
    diagnostics.evaluatedDecision === 'ENTRY_INTENT' ||
    decision.reason === 'REQUIRED_DECISION_AUDIT_FAILED'
  )
    return 'REJECTED_AT_EXECUTION';
  if (diagnostics.evaluationError !== undefined) return 'EVALUATION_ERROR';
  const stages = sideStages(diagnostics.sides);
  if (stages.has(FINAL_VALIDATION_STAGE)) return 'FINAL_VALIDATION';
  if (stages.has(LATE_STAGE)) return 'LATE_STAGE_REJECT';
  return 'EARLY_FILTER';
}

function sideStages(sides: unknown): Set<string> {
  const stages = new Set<string>();
  if (!sides || typeof sides !== 'object') return stages;
  for (const side of Object.values(sides as Record<string, unknown>)) {
    if (!side || typeof side !== 'object') continue;
    const attempts = (side as Record<string, unknown>).candidatesVisited;
    const lists = [
      (side as Record<string, unknown>).stagesVisited,
      ...(Array.isArray(attempts)
        ? attempts.map((attempt) =>
            attempt && typeof attempt === 'object'
              ? (attempt as Record<string, unknown>).stagesVisited
              : undefined,
          )
        : []),
    ];
    for (const list of lists)
      if (Array.isArray(list))
        for (const stage of list) if (typeof stage === 'string') stages.add(stage);
  }
  return stages;
}

export class DecisionBlackBoxPolicy {
  private counters = new Map<string, SymbolCounters>();
  private windowStartedAtMs: number;
  private readonly fullReplayFor: ReadonlySet<DecisionBlackBoxClass>;

  constructor(
    readonly config: DecisionBlackBoxPolicyConfig,
    private readonly deps: {
      now: () => number;
      logger?: DecisionBlackBoxSummaryLogger;
      random?: () => number;
    },
  ) {
    if (!(config.holdSampleRate >= 0 && config.holdSampleRate <= 1))
      throw new Error('DECISION_BLACKBOX_INVALID_SAMPLE_RATE');
    this.fullReplayFor = new Set(config.fullReplayFor);
    this.windowStartedAtMs = deps.now();
  }

  get mode(): DecisionBlackBoxMode {
    return this.config.mode;
  }

  /** Decides persistence and evidence level, counts the decision and emits a due summary. */
  select(decision: StrategyDecisionEnvelope): DecisionBlackBoxSelection {
    const decisionClass = classifyDecision(decision);
    const selection = this.decide(decisionClass);
    this.count(decision, selection);
    this.maybeEmitSummary();
    return selection;
  }

  /** Emits the pending summary window (if any decision was counted). Used at shutdown. */
  flushSummary(): void {
    this.emitSummary(this.deps.now());
  }

  private decide(decisionClass: DecisionBlackBoxClass): DecisionBlackBoxSelection {
    const { mode } = this.config;
    if (mode === 'off') return { persist: false, decisionClass };
    if (mode === 'full') return { persist: true, decisionClass, evidenceLevel: 'FULL_REPLAY' };
    const evidenceLevel = this.fullReplayFor.has(decisionClass) ? 'FULL_REPLAY' : 'COMPACT';
    if (decisionClass !== 'EARLY_FILTER') return { persist: true, decisionClass, evidenceLevel };
    if (
      mode === 'sampled' &&
      this.config.holdSampleRate > 0 &&
      (this.deps.random ?? Math.random)() < this.config.holdSampleRate
    )
      return { persist: true, decisionClass, evidenceLevel: 'COMPACT' };
    return { persist: false, decisionClass };
  }

  private count(decision: StrategyDecisionEnvelope, selection: DecisionBlackBoxSelection): void {
    if (this.config.summaryIntervalMs <= 0) return;
    let counters = this.counters.get(decision.symbol);
    if (!counters) {
      counters = { evaluated: 0, persisted: 0, fullReplay: 0, byClass: {}, byReason: new Map() };
      this.counters.set(decision.symbol, counters);
    }
    counters.evaluated += 1;
    if (selection.persist) {
      counters.persisted += 1;
      if (selection.evidenceLevel === 'FULL_REPLAY') counters.fullReplay += 1;
    }
    counters.byClass[selection.decisionClass] =
      (counters.byClass[selection.decisionClass] ?? 0) + 1;
    const reason =
      counters.byReason.has(decision.reason) || counters.byReason.size < MAX_REASONS_PER_SYMBOL
        ? decision.reason
        : OTHER_REASON;
    counters.byReason.set(reason, (counters.byReason.get(reason) ?? 0) + 1);
  }

  private maybeEmitSummary(): void {
    const interval = this.config.summaryIntervalMs;
    if (interval <= 0) return;
    const now = this.deps.now();
    if (now - this.windowStartedAtMs >= interval) this.emitSummary(now);
  }

  private emitSummary(now: number): void {
    if (this.counters.size > 0)
      this.deps.logger?.info('decision_blackbox_summary', {
        mode: this.config.mode,
        windowStartedAtMs: this.windowStartedAtMs,
        windowMs: now - this.windowStartedAtMs,
        bySymbol: Object.fromEntries(
          [...this.counters].map(([symbol, counters]) => [
            symbol,
            {
              evaluated: counters.evaluated,
              persisted: counters.persisted,
              fullReplay: counters.fullReplay,
              byClass: counters.byClass,
              byReason: Object.fromEntries(counters.byReason),
            },
          ]),
        ),
      });
    this.counters = new Map();
    this.windowStartedAtMs = now;
  }
}
