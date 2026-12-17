import type { CandlePort, OrderBookPort } from '../../../market-data/MarketData';
import {
  MarketSnapshotProvider,
  type AggTradeFeatureReader,
} from '../../../market-data/MarketSnapshotProvider';
import { OrderBookQuoteProvider } from '../../../market-data/OrderBookQuoteProvider';
import {
  ComposedBenchmarkMarketDataPort,
  type BenchmarkMarketDataPort,
} from '../../../market-data/BenchmarkMarketData';
import {
  BlackBoxStrategyDecisionObservation,
  type StrategyDecisionObservationHook,
} from '../../../observability/StrategyDecisionObservation';
import {
  StrategyDecisionBlackBox,
  type DecisionEvidenceSink,
  type MarketSnapshotEvidenceSink,
} from '../../../observability/StrategyDecisionBlackBox';
import type { MicroBurstStrategyContext } from '../domain/MicroBurstStrategy';
import { randomUUID } from 'node:crypto';
import {
  BoundedObservationQueue,
  copyObservation,
} from '../../../observability/BoundedObservationQueue';
import {
  MICRO_EVIDENCE_LIMITS,
  MICRO_INPUT_COPY_LIMITS,
  encodeMicroReplay,
  type MicroBurstExactReplay,
} from '../domain/MicroBurstExactReplay';
import { createDecisionEvidenceV2 } from '../../../observability/StrategyDecisionBlackBox';
import type { MarketSnapshotV1 } from '../../../market-data/MarketSnapshotProvider';
import type { StrategyDecisionEnvelope } from '../../StrategyDecision';
import {
  calculateAggTradeFeaturesV1,
  calculateOrderBookFeaturesV1,
  calculateQuoteFeaturesV1,
} from '../../../market-data/SharedNeutralMarketFeatures';
import type { SnapshotCapability } from '../../../market-data/MarketSnapshotProvider';
import type {
  DecisionBlackBoxClass,
  DecisionBlackBoxPolicy,
} from '../../../observability/DecisionBlackBoxPolicy';

/** Marks a decision record whose market snapshot was intentionally not persisted. */
export const MARKET_SNAPSHOT_NOT_PERSISTED = 'NOT_PERSISTED';

export interface MicroBurstBlackBoxObservationDeps {
  readonly clock: { now(): number };
  readonly candles: CandlePort;
  readonly orderBookFor: (symbol: string) => OrderBookPort | undefined;
  readonly aggTradeFor: (symbol: string) => AggTradeFeatureReader | undefined;
  readonly decisionSink: DecisionEvidenceSink;
  readonly marketSnapshotSink: MarketSnapshotEvidenceSink;
  readonly benchmark?: BenchmarkMarketDataPort;
  /** Persistence policy; absent = persist every decision with full evidence (research). */
  readonly policy?: DecisionBlackBoxPolicy;
}

/**
 * Phase T observational composition for Micro Burst.
 * It reuses runtime-owned shared market state and has no exchange/execution authority.
 */
export function createMicroBurstBlackBoxObservation(
  deps: MicroBurstBlackBoxObservationDeps,
): StrategyDecisionObservationHook<MicroBurstStrategyContext> {
  const quoteFor = (symbol: string) => {
    const book = deps.orderBookFor(symbol.toUpperCase());
    return book ? new OrderBookQuoteProvider(symbol.toUpperCase(), book) : undefined;
  };
  const benchmark =
    deps.benchmark ??
    new ComposedBenchmarkMarketDataPort({
      candles: () => deps.candles,
      quote: quoteFor,
      orderBook: (symbol) => deps.orderBookFor(symbol.toUpperCase()),
    });
  const snapshotProvider = new MarketSnapshotProvider(
    {
      quoteFor,
      orderBookFor: (symbol) => deps.orderBookFor(symbol.toUpperCase()),
      aggTradeFor: (symbol) => deps.aggTradeFor(symbol.toUpperCase()),
      candles: deps.candles,
      benchmark,
    },
    deps.clock,
  );
  const blackBox = new StrategyDecisionBlackBox(
    deps.decisionSink,
    () => deps.clock.now(),
    deps.marketSnapshotSink,
  );

  const legacy = new BlackBoxStrategyDecisionObservation<MicroBurstStrategyContext>(
    snapshotProvider,
    blackBox,
    (strategyId, context) => {
      if (strategyId !== 'MICRO_BURST') return null;
      return {
        symbol: context.symbol,
        quote: true,
        orderBookFeatures: true,
        aggTrade: true,
        candles: { interval: '1m', limit: 30 },
        // The Micro Burst runtime always owns benchmark candles, but it only owns a BTC
        // order-book lease when BTCUSDT itself is enabled. Do not create a hidden feed merely
        // for evidence collection; optional benchmark depth can be added by shared composition later.
        benchmark: {
          descriptor: { id: 'PRIMARY_CRYPTO_BENCHMARK', symbol: 'BTCUSDT' },
          candles: { interval: '1m', limit: 30 },
        },
      };
    },
  );
  const queue = new BoundedObservationQueue<{
    snapshot: MarketSnapshotV1;
    decision: StrategyDecisionEnvelope;
    withMarketSnapshot: boolean;
  }>(
    MICRO_EVIDENCE_LIMITS,
    async ({ snapshot: originalSnapshot, decision, withMarketSnapshot }) => {
      const persistenceStartedAtMs = deps.clock.now();
      const persistenceStartedMono = performance.now();
      const replay = decision.diagnostics.strategyInputReplay as MicroBurstExactReplay | undefined;
      const snapshot =
        replay && withMarketSnapshot
          ? enrichFromExactInput(originalSnapshot, replay, deps.clock.now())
          : originalSnapshot;
      const reference = withMarketSnapshot
        ? await deps.marketSnapshotSink.append(snapshot)
        : {
            snapshotId: snapshot.snapshotId,
            stored: false,
            contentHash: MARKET_SNAPSHOT_NOT_PERSISTED,
          };
      const timing = decision.diagnostics.evaluationTiming as { evaluationFinishedAtMs: number };
      const evaluatedAtReceivedMs = Math.ceil(
        Math.max(
          timing.evaluationFinishedAtMs,
          replay?.context.observedAtMs ?? Number.NEGATIVE_INFINITY,
        ),
      );
      const serializationStartedMono = performance.now();
      const record = createDecisionEvidenceV2(
        snapshot,
        {
          ...decision,
          diagnostics: {
            ...decision.diagnostics,
            ...(decision.diagnostics.strategyInputReplay
              ? {
                  strategyInputReplay: encodeMicroReplay(
                    decision.diagnostics.strategyInputReplay as MicroBurstExactReplay,
                  ),
                }
              : {}),
            persistenceStartedAtMs,
            persistenceClock: 'LOCAL_RECEIVE_TIME',
            originalInputSource: 'ROUTER_SUPPLIED_MICRO_CONTEXT',
            postEvaluationEnrichment: replay ? 'POST_EVALUATION_FROM_EXACT_INPUTS' : 'NONE',
          },
        },
        {
          marketSnapshotId: reference.snapshotId,
          marketSnapshotStored: reference.stored,
          marketSnapshotContentHash: reference.contentHash,
        },
        deps.clock.now(),
        evaluatedAtReceivedMs,
      );
      const serializationDurationMs = performance.now() - serializationStartedMono;
      await deps.decisionSink.append(record);
      await deps.decisionSink.appendPersistenceTiming?.({
        schema: 'DECISION_PERSISTENCE_TIMING',
        schemaVersion: 1,
        decisionId: record.decisionId,
        persistenceStartedAtMs,
        persistenceFinishedAtMs: deps.clock.now(),
        persistenceDurationMs: performance.now() - persistenceStartedMono,
        serializationDurationMs,
        timestampClock: 'LOCAL_RECEIVE_TIME',
        durationClock: 'MONOTONIC',
        completionBoundary: 'SINK_ACK_NOT_FSYNC_ATTESTATION',
      });
    },
  );
  let captureAttempts = 0;
  let captureSucceeded = 0;
  let captureFailures = 0;
  let exactDecisionEmissions = 0;
  let policySkipped = 0;
  const policy = deps.policy;
  return {
    beforeEvaluation: legacy.beforeEvaluation.bind(legacy),
    afterEvaluation: legacy.afterEvaluation.bind(legacy),
    captureExactInput(strategyId, context) {
      if (strategyId !== 'MICRO_BURST') return null;
      captureAttempts++;
      const captureStartedAtMs = deps.clock.now();
      const captureStartedMono = performance.now();
      let captured: MicroBurstStrategyContext;
      try {
        // Nothing is persisted with mode=off, so the frozen input copy would be wasted work.
        captured =
          policy?.mode === 'off'
            ? context
            : copyObservation(context, MICRO_INPUT_COPY_LIMITS).value;
        captureSucceeded++;
      } catch (error) {
        captureFailures++;
        throw error;
      }
      const capturedAtMs = deps.clock.now();
      const absent = {
        requested: false,
        status: 'NOT_REQUESTED' as const,
        health: 'NOT_REQUESTED' as const,
        value: null,
        sourceTimestampMs: null,
        sourceTimestampDomain: 'NONE' as const,
      };
      const snapshot: MarketSnapshotV1 = {
        schemaVersion: 1,
        snapshotId: randomUUID(),
        symbol: captured.symbol,
        captureStartedAtMs,
        capturedAtMs,
        primary: {
          quote: absent,
          orderBookFeatures: absent,
          aggTrade: { ...absent, requestedWindowMs: null },
          candles: { ...absent, interval: null, limit: null },
        },
        health: 'UNAVAILABLE',
        provenance: {
          snapshotSchemaVersion: 1,
          featureSchema: 'SHARED_MARKET_FEATURES_V1',
          symbol: captured.symbol,
          request: { symbol: captured.symbol },
        },
      };
      return {
        context: {
          ...captured,
          inputCaptureTiming: {
            ...captured.inputCaptureTiming,
            captureStartedAtMs,
            capturedAtMs,
            captureDurationMs: performance.now() - captureStartedMono,
            timestampClock: 'LOCAL_RECEIVE_TIME',
            durationClock: 'MONOTONIC',
          },
        },
        snapshot,
      };
    },
    enqueueExactDecision(snapshot, decision) {
      exactDecisionEmissions++;
      // Decide before copying, enriching, hashing or serializing anything.
      const selection = policy?.select(decision) ?? {
        persist: true as const,
        decisionClass: undefined,
        evidenceLevel: 'FULL_REPLAY' as const,
      };
      if (!selection.persist) {
        policySkipped++;
        return 'POLICY_SKIPPED';
      }
      const full = selection.evidenceLevel === 'FULL_REPLAY';
      return queue.enqueue({
        snapshot,
        decision: full
          ? withBlackBoxClass(decision, selection.decisionClass)
          : compactDecision(decision, selection.decisionClass),
        withMarketSnapshot: full,
      });
    },
    close: async () => {
      policy?.flushSummary();
      await queue.close();
    },
    observationHealth: () => ({
      ...queue.health(),
      captureAttempts,
      captureSucceeded,
      captureFailures,
      exactDecisionEmissions,
      policySkipped,
      policyMode: policy?.mode ?? 'full',
      memorySampleAtMs: deps.clock.now(),
      processMemory: process.memoryUsage(),
      byteAccounting: 'CONSERVATIVE_COPY_ESTIMATE_NOT_RETAINED_HEAP',
    }),
  };
}

function withBlackBoxClass(
  decision: StrategyDecisionEnvelope,
  decisionClass: DecisionBlackBoxClass | undefined,
): StrategyDecisionEnvelope {
  if (!decisionClass) return decision;
  return { ...decision, diagnostics: { ...decision.diagnostics, blackBoxClass: decisionClass } };
}

/**
 * Summary-only evidence: drops the exact-input replay (candles, book depth, flow) and the
 * per-candidate attempt lists, keeping the decision, reasons, per-side outcome and timings.
 */
export function compactDecision(
  decision: StrategyDecisionEnvelope,
  decisionClass: DecisionBlackBoxClass | undefined,
): StrategyDecisionEnvelope {
  const diagnostics: Record<string, unknown> = { ...decision.diagnostics };
  const omittedReplay = diagnostics.strategyInputReplay !== undefined;
  delete diagnostics.strategyInputReplay;
  const sides = diagnostics.sides;
  if (sides && typeof sides === 'object')
    diagnostics.sides = Object.fromEntries(
      Object.entries(sides as Record<string, unknown>).map(([side, value]) => {
        if (!value || typeof value !== 'object') return [side, value];
        const rest: Record<string, unknown> = { ...(value as Record<string, unknown>) };
        delete rest.candidatesVisited;
        return [side, rest];
      }),
    );
  return {
    ...decision,
    diagnostics: {
      ...diagnostics,
      ...(decisionClass ? { blackBoxClass: decisionClass } : {}),
      ...(omittedReplay ? { strategyInputReplayOmitted: 'BLACKBOX_POLICY_COMPACT' } : {}),
    },
  };
}

/** Generic features derived after evaluation, exclusively from the frozen original sources. */
function enrichFromExactInput(
  snapshot: MarketSnapshotV1,
  replay: MicroBurstExactReplay,
  derivedAtReceivedMs: number,
): MarketSnapshotV1 {
  const { context } = replay;
  const book = context.executionBook;
  const flow = context.aggTradeFlow;
  const capability = <T extends { health: SnapshotCapability<T>['health'] }>(
    value: T,
    sourceTimestampMs: number | null,
    sourceTimestampDomain: 'LOCAL_CAPTURE' | 'EVENT_TIME',
  ): SnapshotCapability<T> => ({
    requested: true,
    status: value.health === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'AVAILABLE',
    health: value.health,
    value,
    sourceTimestampMs,
    sourceTimestampDomain,
  });
  const primary = { ...snapshot.primary };
  if (book) {
    const bid = book.bidDepth[0]?.price ?? null;
    const ask = book.askDepth[0]?.price ?? null;
    const valid =
      bid !== null && ask !== null && bid > 0 && ask >= bid && [bid, ask].every(Number.isFinite);
    const health =
      book.status !== 'HEALTHY'
        ? book.status
        : !valid
          ? 'ANOMALOUS'
          : snapshot.capturedAtMs - book.observedAtMs > replay.config.bookFreshnessMaxMs
            ? 'STALE'
            : 'HEALTHY';
    primary.quote = capability(
      calculateQuoteFeaturesV1({
        symbol: context.symbol,
        bid,
        ask,
        mid: valid ? (bid! + ask!) / 2 : null,
        spread: valid ? ask! - bid! : null,
        spreadBps: valid ? ((ask! - bid!) / ((bid! + ask!) / 2)) * 10_000 : null,
        health,
        observedAtMs: book.observedAtMs,
        source: 'SYNCHRONIZED_ORDER_BOOK',
      }),
      book.observedAtMs,
      'LOCAL_CAPTURE',
    );
    primary.orderBookFeatures = capability(
      calculateOrderBookFeaturesV1({
        state: {
          bids: book.bidDepth,
          asks: book.askDepth,
          health,
          observedAtMs: book.observedAtMs,
        },
      }),
      book.observedAtMs,
      'LOCAL_CAPTURE',
    );
  }
  if (flow)
    primary.aggTrade = {
      ...capability(
        calculateAggTradeFeaturesV1({
          ...flow,
          buyVolume: flow.buyTakerVolume,
          sellVolume: flow.sellTakerVolume,
          netTakerVolume: flow.netTakerFlow,
        }),
        flow.eventWatermarkMs,
        'EVENT_TIME',
      ),
      requestedWindowMs: flow.requestedWindowMs,
    };
  return {
    ...snapshot,
    primary,
    health: book || flow ? 'PARTIAL' : 'UNAVAILABLE',
    provenance: {
      ...snapshot.provenance,
      request: {
        symbol: context.symbol,
        quote: !!book,
        orderBookFeatures: !!book,
        aggTrade: flow ? { windowMs: flow.requestedWindowMs } : false,
      },
      derivation: { kind: 'POST_EVALUATION_FROM_EXACT_INPUTS', derivedAtReceivedMs },
    },
  };
}
