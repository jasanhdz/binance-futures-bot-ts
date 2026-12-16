import { type Candle, type Side } from '../../../shared/types';
import type { MarketDataPort } from '../../../market-data/MarketData';
import { getCandleProvenance } from '../../../market-data/CandleProvenance';
import {
  prepareClosedCandles,
  validateCandleSequence,
} from '../../../market-data/CandleIntegrity';
import {
  type BtcContext,
  type BtcDataStatus,
  type DataQualityDiagnostics,
  type MicroBurstCandleSet,
  type MicroBurstConfig,
  type MicroBurstContext,
  type MicroBurstDecisionPrice,
  type MicroRegime,
  type OrderBookSnapshot,
  defaultMicroBurstConfig,
} from './MicroBurstTypes';
import type { MicroBurstReferencePrice } from './MicroBurstReferencePrice';
import { analyzeBookPressure, isBookHealthy } from './MicroBurstBookPressureAnalyzer';
import { hasBtcConflict } from './MicroBurstBtcContext';
import { analyzeMicroMomentum } from './MicroBurstMomentumAnalyzer';
import { classifyMicroRegime } from './MicroBurstMicroRegime';
import { detectSupportResistance } from './MicroBurstSupportResistance';
import { copyObservation } from '../../../observability/BoundedObservationQueue';
import type {
  LocalCausalStateWatermark,
} from '../../../market-data/LocalCausalWatermark';

const SOURCE_COPY_LIMITS = { maxBytes: 2 * 1024 * 1024, maxNodes: 40_000, maxDepth: 16 };

/** Micro's existing one-as-of REST semantics use the shared exchange candle capability. */
export type CandleSnapshotProvider = Pick<MarketDataPort, 'getCandles'>;

export interface BtcMicroContextProvider {
  getBtcContext(): BtcContext | undefined;
}

export interface OrderBookSnapshotProvider {
  getDepthSnapshot(symbol: string): OrderBookSnapshot | undefined;
}

export interface ReferencePriceProvider {
  getReferencePrice(
    symbol: string,
    bookSnapshot?: {
      bidDepth: { price: number }[];
      askDepth: { price: number }[];
    },
  ): MicroBurstReferencePrice | undefined;
}

export interface AggTradeFlowProvider {
  getTakerFlow(symbol: string): {
    buyVolume: number;
    sellVolume: number;
    netTakerVolume: number;
    tradeCount: number;
    requestedWindowMs: number;
    observedWindowMs: number;
    observedSampleCount: number;
    eventWatermarkMs: number | null;
    capacityTruncated: boolean;
    coverageStartedAtMs: number | null;
    continuityUncertain?: boolean;
    pendingGapCount?: number;
    confirmedGapCount?: number;
    localCausality?: LocalCausalStateWatermark | null;
    windowComplete: boolean;
    gapFree: boolean;
  };
}

export interface MicroBurstContextBuilderDeps {
  candles: CandleSnapshotProvider;
  btc?: BtcMicroContextProvider;
  book?: OrderBookSnapshotProvider;
  referencePrice?: ReferencePriceProvider;
  aggTradeFlow?: AggTradeFlowProvider;
}

export interface MicroBurstContextBuildOptions {
  snapshotAtMs: number;
  localNowAtMs?: number;
  getLocalNowAtMs?: () => number;
  timingClock?: { localNow(): number; monotonicNow(): number };
  config?: Partial<MicroBurstConfig>;
}

export function filterClosedCandles(candles: Candle[], snapshotAtMs: number): Candle[] {
  return candles.filter((candle) => candle.closeTime <= snapshotAtMs);
}

function isStrictlyOrdered(candles: Candle[]): boolean {
  return candles.every(
    (candle, index) =>
      Number.isFinite(candle.openTime) &&
      Number.isFinite(candle.closeTime) &&
      candle.closeTime >= candle.openTime &&
      (index === 0 || candles[index - 1].closeTime < candle.closeTime),
  );
}

function freshnessMs(snapshotAtMs: number, candles: Candle[]): number {
  const latestCloseTime = candles[candles.length - 1]?.closeTime;
  return latestCloseTime === undefined ? Infinity : snapshotAtMs - latestCloseTime;
}

function btcStatusAt(
  btcContext: BtcContext | undefined,
  localNowAtMs: number,
  freshnessMaxMs: number,
): BtcDataStatus {
  if (!btcContext) return 'UNAVAILABLE';
  const ageMs = localNowAtMs - btcContext.receivedAtMs;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > freshnessMaxMs) return 'STALE';
  return 'HEALTHY';
}

function getDataQuality(
  snapshotAtMs: number,
  rawCandleSets: MicroBurstCandleSet,
  closedCandleSets: MicroBurstCandleSet,
  bookSnapshot: OrderBookSnapshot | undefined,
  btcContext: BtcContext | undefined,
  levelsAvailableAt: number | null,
  config: MicroBurstConfig,
  bookStatus: DataQualityDiagnostics['bookStatus'],
  aggTradeFlow: ReturnType<AggTradeFlowProvider['getTakerFlow']> | undefined,
  localNowAtMs: number,
): DataQualityDiagnostics {
  const freshness1mMs = freshnessMs(snapshotAtMs, closedCandleSets.candles1m);
  const freshness3mMs = freshnessMs(snapshotAtMs, closedCandleSets.candles3m);
  const freshness5mMs = freshnessMs(snapshotAtMs, closedCandleSets.candles5m);
  const btcStatus = btcStatusAt(btcContext, localNowAtMs, config.btcFreshnessMaxMs);
  const bookAgeMs = bookSnapshot ? localNowAtMs - bookSnapshot.observedAtMs : null;
  const btcAgeMs = btcContext ? localNowAtMs - btcContext.receivedAtMs : null;
  const btcEventAgeMs = btcContext ? snapshotAtMs - btcContext.observedAtMs : null;
  const btcEventStatus: BtcDataStatus =
    btcEventAgeMs === null
      ? 'UNAVAILABLE'
      : Number.isFinite(btcEventAgeMs) &&
          btcEventAgeMs >= 0 &&
          btcEventAgeMs <= config.btcFreshnessMaxMs
        ? 'HEALTHY'
        : 'STALE';
  const invalidReasons: string[] = [];

  for (const [label, values, interval] of [
    ['1m', rawCandleSets.candles1m, 60_000],
    ['3m', rawCandleSets.candles3m, 180_000],
    ['5m', rawCandleSets.candles5m, 300_000],
  ] as const) {
    const problem = validateCandleSequence(values, interval);
    if (problem) invalidReasons.push(`${label}_${problem}`);
  }

  if (!isStrictlyOrdered(rawCandleSets.candles1m)) invalidReasons.push('invalid_1m_order');
  if (!isStrictlyOrdered(rawCandleSets.candles3m)) invalidReasons.push('invalid_3m_order');
  if (!isStrictlyOrdered(rawCandleSets.candles5m)) invalidReasons.push('invalid_5m_order');
  if (closedCandleSets.candles1m.length < 30) invalidReasons.push('insufficient_1m_candles');
  if (closedCandleSets.candles3m.length < 20) invalidReasons.push('insufficient_3m_candles');
  if (closedCandleSets.candles5m.length < 15) invalidReasons.push('insufficient_5m_candles');
  if (freshness1mMs > config.candleFreshness1mMaxMs) invalidReasons.push('stale_1m_candles');
  if (freshness3mMs > config.candleFreshness3mMaxMs) invalidReasons.push('stale_3m_candles');
  if (freshness5mMs > config.candleFreshness5mMaxMs) invalidReasons.push('stale_5m_candles');
  if (bookStatus !== 'HEALTHY') invalidReasons.push(`book_${bookStatus.toLowerCase()}`);
  if (btcStatus !== 'HEALTHY') invalidReasons.push(`btc_${btcStatus.toLowerCase()}`);
  if (btcContext) {
    const eventAge = snapshotAtMs - btcContext.observedAtMs;
    if (!Number.isFinite(eventAge) || eventAge < 0) invalidReasons.push('btc_event_invalid');
    else if (eventAge > config.btcFreshnessMaxMs) invalidReasons.push('btc_event_stale');
    if (
      ![btcContext.ret1m, btcContext.ret3m, btcContext.ret5m, btcContext.acceleration].every(
        Number.isFinite,
      )
    )
      invalidReasons.push('btc_invalid_returns');
  }
  if (levelsAvailableAt !== null && levelsAvailableAt > snapshotAtMs)
    invalidReasons.push('future_support_resistance_level');
  if (aggTradeFlow && !aggTradeFlow.windowComplete)
    invalidReasons.push('agg_trade_window_incomplete');
  if (
    aggTradeFlow &&
    !aggTradeFlow.gapFree &&
    (aggTradeFlow.confirmedGapCount ?? 0) === 0 &&
    (aggTradeFlow.pendingGapCount ?? 0) === 0 &&
    aggTradeFlow.continuityUncertain
  )
    invalidReasons.push('agg_trade_continuity_uncertain');
  if (aggTradeFlow?.capacityTruncated) invalidReasons.push('agg_trade_capacity_truncated');
  if (
    aggTradeFlow &&
    !aggTradeFlow.gapFree &&
    ((aggTradeFlow.confirmedGapCount ?? 0) > 0 ||
      (aggTradeFlow.pendingGapCount ?? 0) > 0 ||
      aggTradeFlow.continuityUncertain !== true)
  )
    invalidReasons.push('agg_trade_gap');

  const closedCandlesOnly = Object.values(closedCandleSets)
    .flat()
    .every((candle) => candle.closeTime <= snapshotAtMs);

  return {
    snapshotAtMs,
    latestClosed1mAt:
      closedCandleSets.candles1m[closedCandleSets.candles1m.length - 1]?.closeTime ?? 0,
    latestClosed3mAt:
      closedCandleSets.candles3m[closedCandleSets.candles3m.length - 1]?.closeTime ?? 0,
    latestClosed5mAt:
      closedCandleSets.candles5m[closedCandleSets.candles5m.length - 1]?.closeTime ?? 0,
    freshness1mMs,
    freshness3mMs,
    freshness5mMs,
    bookAgeMs,
    btcAgeMs,
    bookStatus,
    btcStatus,
    btcFreshness: {
      receiveAgeMs: btcAgeMs,
      receiveStatus: btcStatus,
      receiveClock: 'LOCAL_WALL',
      eventAgeMs: btcEventAgeMs,
      eventStatus: btcEventStatus,
      eventClock: 'EXCHANGE_SNAPSHOT',
      eventUncertaintyMs: null,
      microEligibleAtSnapshot:
        btcStatus === 'HEALTHY' &&
        btcEventStatus === 'HEALTHY' &&
        !invalidReasons.includes('btc_invalid_returns'),
    },
    closedCandlesOnly,
    levelsAvailableAt,
    contextValid: invalidReasons.length === 0,
    invalidReasons,
  };
}

function computeStructuralClarity(
  regime: MicroRegime,
  nearSupport: boolean,
  nearResistance: boolean,
  momentumDirection: Side | 'NEUTRAL',
  momentumStrength: number,
  bookHealthy: boolean,
): boolean {
  // EXPERIMENTAL_DEFAULT: volatile-regime avoidance is not a correctness invariant.
  if (regime === 'VOLATILE') return false;
  return (
    (nearSupport || nearResistance) &&
    momentumDirection !== 'NEUTRAL' &&
    momentumStrength >= 0.3 &&
    bookHealthy
  );
}

export async function buildMicroBurstContext(
  symbol: string,
  deps: MicroBurstContextBuilderDeps,
  options: MicroBurstContextBuildOptions,
): Promise<MicroBurstContext> {
  const config = { ...defaultMicroBurstConfig(), ...options.config };
  const snapshotAtMs = options.snapshotAtMs;
  if (!Number.isFinite(snapshotAtMs) || snapshotAtMs <= 0) {
    throw new Error('MICRO_BURST_INVALID_SNAPSHOT_AT');
  }

  const localNow = () => options.timingClock?.localNow() ?? null;
  const monotonicNow = () => options.timingClock?.monotonicNow() ?? null;
  const elapsed = (start: number | null) => (start === null ? null : monotonicNow()! - start);
  const contextStartedMono = monotonicNow();
  const contextStartedAtMs = localNow();
  const candleReads: Record<string, unknown> = {};
  const readCandles = async (interval: string, limit: number) => {
    const requestedAtMs = localNow();
    const start = monotonicNow();
    const result = await deps.candles.getCandles(symbol, interval, limit);
    const receivedAtMs = localNow();
    // Detach adapter-owned cache arrays at each response, before waiting for other series.
    const candles = copyObservation(result, SOURCE_COPY_LIMITS).value;
    const closed = candles.filter((c) => c.closeTime <= snapshotAtMs);
    candleReads[interval] = {
      requestedAtMs,
      receivedAtMs,
      durationMs: elapsed(start),
      lastClosedAtMs: closed[closed.length - 1]?.closeTime ?? null,
      adapterEnqueuedAtMs: null,
      adapterDequeuedAtMs: null,
      provenance: {
        normalizedCache: 'UNKNOWN',
        transportCache: 'UNKNOWN',
        originRequestedAtMs: null,
        originReceivedAtMs: null,
        ...getCandleProvenance(result),
        closureCriterion: 'closeTime <= exchangeSnapshotTimeMs',
        classificationExchangeTimeMs: snapshotAtMs,
        exchangeFinalization: 'UNKNOWN',
      },
    };
    return candles;
  };
  const [rawCandles1m, rawCandles3m, rawCandles5m] = await Promise.all([
    readCandles('1m', 100),
    readCandles('3m', 80),
    readCandles('5m', 60),
  ]);
  const localNowAtMs = options.getLocalNowAtMs?.() ?? options.localNowAtMs ?? snapshotAtMs;
  const rawCandleSets = {
    candles1m: rawCandles1m,
    candles3m: rawCandles3m,
    candles5m: rawCandles5m,
  };
  const prepared = {
    candles1m: prepareClosedCandles(
      rawCandles1m,
      60_000,
      snapshotAtMs,
      config.candleFreshness1mMaxMs,
    ),
    candles3m: prepareClosedCandles(
      rawCandles3m,
      180_000,
      snapshotAtMs,
      config.candleFreshness3mMaxMs,
    ),
    candles5m: prepareClosedCandles(
      rawCandles5m,
      300_000,
      snapshotAtMs,
      config.candleFreshness5mMaxMs,
    ),
  };
  const candles: MicroBurstCandleSet = {
    candles1m: prepared.candles1m.candles,
    candles3m: prepared.candles3m.candles,
    candles5m: prepared.candles5m.candles,
  };
  const currentPrice = candles.candles1m[candles.candles1m.length - 1]?.close ?? 0;
  const decisionPrice: MicroBurstDecisionPrice = Object.freeze({
    price: currentPrice,
    source: 'CANDLE',
    observedAtMs: candles.candles1m[candles.candles1m.length - 1]?.closeTime ?? 0,
  });
  const levels = detectSupportResistance(candles.candles5m, {
    lookbackBars: config.srLookbackBars,
    pivotLeftBars: config.srPivotLeftBars,
    pivotRightBars: config.srPivotRightBars,
    clusterToleranceBps: config.srClusterToleranceBps,
    minStrength: config.srMinStrength,
    nearLevelThresholdBps: config.nearLevelThresholdBps,
    snapshotAtMs,
  });
  const levelsAvailableAt = levels.levels.length
    ? Math.max(...levels.levels.map((level) => level.availableAtMs))
    : null;
  const momentum = analyzeMicroMomentum(
    candles.candles1m,
    candles.candles3m,
    candles.candles5m,
    config.momentumSlopePeriod,
  );
  const sourceBook = deps.book?.getDepthSnapshot(symbol);
  const bookSnapshot = sourceBook
    ? copyObservation(sourceBook, SOURCE_COPY_LIMITS).value
    : undefined;
  const bookPressure = analyzeBookPressure(
    bookSnapshot,
    localNowAtMs ?? snapshotAtMs,
    {
      anomalySpreadBps: config.bookAnomalySpreadBps,
      minImbalance: config.bookMinImbalance,
      freshnessMaxMs: config.bookFreshnessMaxMs,
    },
    bookSnapshot?.temporalHistory,
  );
  const btcRaw = deps.btc?.getBtcContext();
  const candidateSide: Side | 'NEUTRAL' =
    levels.nearest.structuralPosition === 'near_support'
      ? 'LONG'
      : levels.nearest.structuralPosition === 'near_resistance'
        ? 'SHORT'
        : 'NEUTRAL';
  const btcContext = btcRaw
    ? {
        ...btcRaw,
        conflictFlag: hasBtcConflict(candidateSide, btcRaw, config.btcConflictThresholdBps),
      }
    : null;
  const microRegime = classifyMicroRegime(candles.candles5m);
  const structuralClarity = computeStructuralClarity(
    microRegime,
    levels.nearest.structuralPosition === 'near_support',
    levels.nearest.structuralPosition === 'near_resistance',
    momentum.direction,
    momentum.strength,
    isBookHealthy(bookPressure),
  );
  const aggTradeFlow = deps.aggTradeFlow?.getTakerFlow(symbol);
  const dataQuality = getDataQuality(
    snapshotAtMs,
    rawCandleSets,
    candles,
    bookSnapshot,
    btcRaw,
    levelsAvailableAt,
    config,
    bookPressure.status,
    aggTradeFlow,
    localNowAtMs,
  );
  for (const [key, value] of Object.entries(prepared)) {
    for (const reason of value.reasons) {
      const labeled = `${key.replace('candles', '')}_${reason}`;
      if (!dataQuality.invalidReasons.includes(labeled)) dataQuality.invalidReasons.push(labeled);
    }
  }
  dataQuality.contextValid = dataQuality.invalidReasons.length === 0;
  const localCausalSources = {
    depth: bookSnapshot?.localCausality ?? null,
    aggTrade: aggTradeFlow?.localCausality ?? null,
  };
  const localCausalGenerations = Object.values(localCausalSources)
    .filter((source): source is LocalCausalStateWatermark => source !== null)
    .map((source) => source.processGenerationId);
  const localCausalGenerationId = localCausalGenerations[0] ?? null;
  const localCausalGenerationConsistent = localCausalGenerations.every(
    (generation) => generation === localCausalGenerationId,
  );
  if (!localCausalGenerationConsistent) {
    dataQuality.invalidReasons.push('local_causal_process_generation_mismatch');
    dataQuality.contextValid = false;
  }
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
    dataQuality.contextValid = false;
    dataQuality.invalidReasons.push('invalid_reference_price');
  }

  const contextBuiltAtMs = localNow();
  const contextBuiltAtMonotonicMs = monotonicNow();
  return {
    inputSources: {
      rawCandles: rawCandleSets,
      book: bookSnapshot ?? null,
      builderConfig: config,
      timing: {
        contextStartedAtMs,
        contextBuiltAtMs,
        contextDurationMs: elapsed(contextStartedMono),
        contextBuiltAtMonotonicMs,
        durationClock: 'MONOTONIC',
        localClock: 'LOCAL_RECEIVE_TIME',
        asOfClock: 'EXCHANGE_TIME',
        candleReads,
        depthEventAtMs: null,
        depthTransactionAtMs: null,
        depthReceivedAtMs: bookSnapshot?.observedAtMs ?? null,
        btcEventAtMs: btcRaw?.observedAtMs ?? null,
        btcReceivedAtMs: btcRaw?.receivedAtMs ?? null,
        aggTradeEventAtMs: aggTradeFlow?.eventWatermarkMs ?? null,
        aggTradeReceivedAtMs: null,
        localCausalContext: {
          schemaVersion: 1,
          processGenerationId: localCausalGenerationConsistent ? localCausalGenerationId : null,
          captureLocalReceivedAtMs: contextBuiltAtMs,
          captureMonotonicAtMs: contextBuiltAtMonotonicMs,
          sourceGenerationsConsistent: localCausalGenerationConsistent,
          sources: localCausalSources,
        },
      },
    },
    symbol,
    timestamp: snapshotAtMs,
    currentPrice,
    decisionPrice,
    candles,
    levels,
    momentum,
    bookPressure,
    btcContext,
    structuralClarity,
    microRegime,
    dataQuality,
    ...(aggTradeFlow
      ? {
          aggTradeFlow: {
            buyTakerVolume: aggTradeFlow.buyVolume,
            sellTakerVolume: aggTradeFlow.sellVolume,
            netTakerFlow: aggTradeFlow.netTakerVolume,
            tradeCount: aggTradeFlow.tradeCount,
            requestedWindowMs: aggTradeFlow.requestedWindowMs,
            observedWindowMs: aggTradeFlow.observedWindowMs,
            observedSampleCount: aggTradeFlow.observedSampleCount,
            eventWatermarkMs: aggTradeFlow.eventWatermarkMs,
            capacityTruncated: aggTradeFlow.capacityTruncated,
            coverageStartedAtMs: aggTradeFlow.coverageStartedAtMs,
            windowComplete: aggTradeFlow.windowComplete,
            gapFree: aggTradeFlow.gapFree,
            localCausality: aggTradeFlow.localCausality ?? null,
          },
        }
      : {}),
  };
}
