import { type AggTradeEvent } from './MarketData';
import type { LocalCausalStateWatermark } from './LocalCausalWatermark';

// Time retention is authoritative; this only prevents unbounded memory use during a feed failure.
const DEFAULT_EMERGENCY_MAX_BUFFER_SIZE = 50_000;
export const ROLLING_AGG_TRADE_MAX_AGE_MS = 300_000;

interface Clock {
  now(): number;
}

export interface AggTradeGap {
  previousAggregateTradeId: number;
  nextAggregateTradeId: number;
  previousFirstTradeId?: number;
  previousLastTradeId?: number;
  nextFirstTradeId?: number;
  nextLastTradeId?: number;
  previousEventTimeMs: number | null;
  nextEventTimeMs: number;
  dedupeKey: string;
}

export interface AggTradeContinuityDiagnostics {
  coverageStartedAtMs: number | null;
  eventWatermarkMs: number | null;
  firstAggregateTradeId: number | null;
  lastAggregateTradeId: number | null;
  lastAggregateEventTimeMs: number | null;
  pendingGapCount: number;
  confirmedGapCount: number;
  latestGap: AggTradeGap | null;
  continuityUncertain: boolean;
  localCausality: LocalCausalStateWatermark | null;
}

interface AggTradeGapInterval {
  startedAtMs: number;
  endedAtMs: number;
  previousAggregateTradeId: number;
  nextAggregateTradeId: number;
  previousFirstTradeId?: number;
  previousLastTradeId?: number;
  nextFirstTradeId?: number;
  nextLastTradeId?: number;
  dedupeKey: string;
}

interface PendingGap {
  previousAggregateTradeId: number;
  nextAggregateTradeId: number;
  previousEvent: AggTradeEvent | null;
  nextEvent: AggTradeEvent;
}

export class RollingAggTradeBuffer {
  private readonly buffer: AggTradeEvent[] = [];
  private readonly maxSize: number;
  private readonly maxAgeMs: number;
  private eventWatermarkMs: number | null = null;
  private coverageStartedAtMs: number | null = null;
  private lastCapacityEvictedEventTime: number | null = null;
  private readonly gapIntervals: AggTradeGapInterval[] = [];
  private readonly gapKeys = new Set<string>();
  private lastAggregateTradeId: number | null = null;
  private lastAggregateEventTimeMs: number | null = null;
  private missingIdentityEventTimeMs: number | null = null;
  private lastAggregateEvent: AggTradeEvent | null = null;
  private lastTradeEventTimeMs: number | null = null;
  private readonly pendingGaps = new Map<number, PendingGap>();
  private continuityUncertain = false;
  private firstAggregateTradeId: number | null = null;
  private latestGap: AggTradeGap | null = null;
  private localProcessGenerationId: string | null = null;
  private localConnectionGeneration = 0;
  private localLastAppliedConnectionGeneration: number | null = null;
  private localReceivedSequence = 0;
  private localAppliedStateVersion = 0;
  private localLastAppliedReceiveSequence: number | null = null;
  private localReceivedMonotonicAtMs: number | null = null;
  private localAppliedMonotonicAtMs: number | null = null;

  constructor(
    clock: Clock,
    maxSize = DEFAULT_EMERGENCY_MAX_BUFFER_SIZE,
    maxAgeMs = ROLLING_AGG_TRADE_MAX_AGE_MS,
    private readonly onGap?: (gap: AggTradeGap) => void,
    private readonly hasPersistedGap?: (fromMs: number, toMs: number) => boolean,
  ) {
    // Retain the clock argument for source compatibility. Event time is the sole retention clock.
    void clock;
    this.maxSize = maxSize;
    this.maxAgeMs = maxAgeMs;
  }

  push(event: AggTradeEvent): void {
    if (!Number.isFinite(event.price) || event.price <= 0) return;
    if (!Number.isFinite(event.quantity) || event.quantity < 0) return;
    if (!Number.isFinite(event.eventTime) || event.eventTime <= 0) return;

    const causal = event.localCausality;
    if (causal) {
      if (causal.processGenerationId !== this.localProcessGenerationId) {
        this.localProcessGenerationId = causal.processGenerationId;
        this.localConnectionGeneration = causal.connectionGeneration;
        this.localReceivedSequence = 0;
        this.localLastAppliedConnectionGeneration = null;
        this.localLastAppliedReceiveSequence = null;
        this.localAppliedStateVersion = 0;
        this.localReceivedMonotonicAtMs = null;
        this.localAppliedMonotonicAtMs = null;
      }
      if (causal.connectionGeneration !== this.localConnectionGeneration) {
        this.localConnectionGeneration = causal.connectionGeneration;
      }
      this.localReceivedSequence = Math.max(this.localReceivedSequence, causal.receiveSequence);
      this.localReceivedMonotonicAtMs = causal.receivedMonotonicAtMs;
      this.localAppliedStateVersion++;
      this.localLastAppliedConnectionGeneration = causal.connectionGeneration;
      this.localLastAppliedReceiveSequence = causal.receiveSequence;
      this.localAppliedMonotonicAtMs = performance.now();
    }

    this.eventWatermarkMs = Math.max(this.eventWatermarkMs ?? event.eventTime, event.eventTime);
    if (this.coverageStartedAtMs === null) this.coverageStartedAtMs = event.eventTime;
    const hasAggregateIdentity =
      Number.isSafeInteger(event.aggregateTradeId) && event.aggregateTradeId! >= 0;
    if (!hasAggregateIdentity)
      this.missingIdentityEventTimeMs = Math.max(
        this.missingIdentityEventTimeMs ?? event.eventTime,
        event.eventTime,
      );
    if (hasAggregateIdentity) {
      this.firstAggregateTradeId ??= event.aggregateTradeId!;
      this.pendingGaps.delete(event.aggregateTradeId!);
      for (const [missingId, pending] of this.pendingGaps) {
        if (event.aggregateTradeId! > missingId + 1) {
          this.pendingGaps.delete(missingId);
          this.confirmGap(pending);
        }
      }
    }
    if (
      hasAggregateIdentity &&
      this.lastAggregateTradeId !== null &&
      event.aggregateTradeId! > this.lastAggregateTradeId + 1
    ) {
      const previousAggregateTradeId = this.lastAggregateTradeId;
      const nextAggregateTradeId = event.aggregateTradeId!;
      const previousEvent = this.lastAggregateEvent;
      const dedupeKey = `${previousAggregateTradeId}:${nextAggregateTradeId}`;
      if (!this.gapKeys.has(dedupeKey))
        this.pendingGaps.set(previousAggregateTradeId + 1, {
          previousAggregateTradeId,
          nextAggregateTradeId,
          previousEvent,
          nextEvent: event,
        });
    }
    if (hasAggregateIdentity) {
      this.lastAggregateTradeId = Math.max(
        this.lastAggregateTradeId ?? -1,
        event.aggregateTradeId!,
      );
      if (this.lastAggregateTradeId === event.aggregateTradeId) this.lastAggregateEvent = event;
      if (this.lastAggregateTradeId === event.aggregateTradeId)
        this.lastAggregateEventTimeMs = event.eventTime;
    }
    this.lastTradeEventTimeMs = Math.max(
      this.lastTradeEventTimeMs ?? event.eventTime,
      event.eventTime,
    );
    this.pruneExpired();
    if (event.eventTime <= this.eventWatermarkMs - this.maxAgeMs) return;

    let insertAt = this.buffer.length;
    while (insertAt > 0 && this.buffer[insertAt - 1].eventTime > event.eventTime) {
      insertAt--;
    }
    this.buffer.splice(insertAt, 0, event);

    while (this.buffer.length > this.maxSize) {
      const evicted = this.buffer.shift();
      if (evicted) this.lastCapacityEvictedEventTime = evicted.eventTime;
    }
  }

  private confirmGap(pending: PendingGap): void {
    const dedupeKey = `${pending.previousAggregateTradeId}:${pending.nextAggregateTradeId}`;
    if (this.gapKeys.has(dedupeKey)) return;
    this.gapKeys.add(dedupeKey);
    this.gapIntervals.push({
      startedAtMs: pending.previousEvent?.eventTime ?? pending.nextEvent.eventTime,
      endedAtMs: pending.nextEvent.eventTime,
      previousAggregateTradeId: pending.previousAggregateTradeId,
      nextAggregateTradeId: pending.nextAggregateTradeId,
      dedupeKey,
    });
    const gap = {
      previousAggregateTradeId: pending.previousAggregateTradeId,
      nextAggregateTradeId: pending.nextAggregateTradeId,
      previousFirstTradeId: pending.previousEvent?.firstTradeId,
      previousLastTradeId: pending.previousEvent?.lastTradeId,
      nextFirstTradeId: pending.nextEvent.firstTradeId,
      nextLastTradeId: pending.nextEvent.lastTradeId,
      previousEventTimeMs: pending.previousEvent?.eventTime ?? null,
      nextEventTimeMs: pending.nextEvent.eventTime,
      dedupeKey,
    };
    this.latestGap = gap;
    this.onGap?.(gap);
  }

  getContinuityDiagnostics(): AggTradeContinuityDiagnostics {
    return {
      coverageStartedAtMs: this.coverageStartedAtMs,
      eventWatermarkMs: this.eventWatermarkMs,
      firstAggregateTradeId: this.firstAggregateTradeId,
      lastAggregateTradeId: this.lastAggregateTradeId,
      lastAggregateEventTimeMs: this.lastAggregateEventTimeMs,
      pendingGapCount: this.pendingGaps.size,
      confirmedGapCount: this.gapIntervals.length,
      latestGap: this.latestGap,
      continuityUncertain: this.continuityUncertain,
      localCausality: this.getLocalCausalityWatermark(),
    };
  }

  getRecent(maxAgeMs?: number): ReadonlyArray<AggTradeEvent> {
    const requestedWindowMs = maxAgeMs ?? this.maxAgeMs;
    if (this.eventWatermarkMs === null) return [];
    const start = this.firstIndexAfter(this.eventWatermarkMs - requestedWindowMs);
    return start === this.buffer.length ? [] : this.buffer.slice(start);
  }

  /** First buffer index whose eventTime is > timeMs (the buffer is eventTime-ordered). */
  private firstIndexAfter(timeMs: number): number {
    let low = 0;
    let high = this.buffer.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.buffer[mid].eventTime > timeMs) high = mid;
      else low = mid + 1;
    }
    return low;
  }

  getTakerFlow(maxAgeMs?: number): {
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
    continuityUncertain: boolean;
    pendingGapCount: number;
    confirmedGapCount: number;
    localCausality: LocalCausalStateWatermark | null;
    windowComplete: boolean;
    gapFree: boolean;
  } {
    const requestedWindowMs = maxAgeMs ?? this.maxAgeMs;
    const recent = this.getRecent(requestedWindowMs);
    const gapFree = this.isCurrentWindowGapFree(requestedWindowMs);
    let buyVolume = 0;
    let sellVolume = 0;

    for (const trade of recent) {
      if (trade.isBuyerMaker) {
        sellVolume += trade.quantity;
      } else {
        buyVolume += trade.quantity;
      }
    }

    return {
      buyVolume,
      sellVolume,
      netTakerVolume: buyVolume - sellVolume,
      tradeCount: recent.length,
      requestedWindowMs,
      observedWindowMs:
        recent.length > 1 ? recent[recent.length - 1].eventTime - recent[0].eventTime : 0,
      observedSampleCount: recent.length,
      eventWatermarkMs: this.eventWatermarkMs,
      capacityTruncated:
        this.lastCapacityEvictedEventTime !== null &&
        this.eventWatermarkMs !== null &&
        this.lastCapacityEvictedEventTime > this.eventWatermarkMs - requestedWindowMs,
      coverageStartedAtMs: this.coverageStartedAtMs,
      continuityUncertain: this.continuityUncertain,
      pendingGapCount: this.pendingGaps.size,
      confirmedGapCount: this.gapIntervals.length,
      localCausality: this.getLocalCausalityWatermark(),
      windowComplete:
        this.coverageStartedAtMs !== null &&
        this.eventWatermarkMs !== null &&
        this.eventWatermarkMs - this.coverageStartedAtMs >= requestedWindowMs &&
        gapFree &&
        !(
          this.lastCapacityEvictedEventTime !== null &&
          this.lastCapacityEvictedEventTime > this.eventWatermarkMs - requestedWindowMs
        ),
      gapFree,
    };
  }

  clear(): void {
    this.buffer.length = 0;
    this.eventWatermarkMs = null;
    this.coverageStartedAtMs = null;
    this.lastCapacityEvictedEventTime = null;
    this.gapIntervals.length = 0;
    this.gapKeys.clear();
    this.lastAggregateTradeId = null;
    this.lastAggregateEventTimeMs = null;
    this.firstAggregateTradeId = null;
    this.latestGap = null;
    this.missingIdentityEventTimeMs = null;
    this.lastAggregateEvent = null;
    this.lastTradeEventTimeMs = null;
    this.pendingGaps.clear();
    this.continuityUncertain = false;
    this.localProcessGenerationId = null;
    this.localConnectionGeneration = 0;
    this.localLastAppliedConnectionGeneration = null;
    this.localReceivedSequence = 0;
    this.localAppliedStateVersion = 0;
    this.localLastAppliedReceiveSequence = null;
    this.localReceivedMonotonicAtMs = null;
    this.localAppliedMonotonicAtMs = null;
  }

  private getLocalCausalityWatermark(): LocalCausalStateWatermark | null {
    if (!this.localProcessGenerationId) return null;
    return Object.freeze({
      schemaVersion: 1,
      processGenerationId: this.localProcessGenerationId,
      connectionGeneration: this.localConnectionGeneration,
      receivedSequence: this.localReceivedSequence,
      lastAppliedConnectionGeneration: this.localLastAppliedConnectionGeneration,
      lastAppliedReceiveSequence: this.localLastAppliedReceiveSequence,
      appliedStateVersion: this.localAppliedStateVersion,
      receivedMonotonicAtMs: this.localReceivedMonotonicAtMs,
      appliedMonotonicAtMs: this.localAppliedMonotonicAtMs,
    });
  }

  markContinuityUncertain(): void {
    this.buffer.length = 0;
    this.eventWatermarkMs = null;
    this.coverageStartedAtMs = null;
    this.lastCapacityEvictedEventTime = null;
    this.gapIntervals.length = 0;
    this.gapKeys.clear();
    this.lastAggregateTradeId = null;
    this.lastAggregateEventTimeMs = null;
    this.firstAggregateTradeId = null;
    this.latestGap = null;
    this.missingIdentityEventTimeMs = null;
    this.lastAggregateEvent = null;
    this.lastTradeEventTimeMs = null;
    this.pendingGaps.clear();
    this.continuityUncertain = true;
  }

  size(): number {
    return this.buffer.length;
  }

  private pruneExpired(): void {
    if (this.eventWatermarkMs === null) return;
    const cutoff = this.eventWatermarkMs - this.maxAgeMs;
    for (const [missingId, pending] of this.pendingGaps) {
      if (pending.nextEvent.eventTime <= cutoff) {
        this.pendingGaps.delete(missingId);
        this.confirmGap(pending);
      }
    }
    // One splice per expiry batch (not a shift per trade) and no gap-index rebuild unless a gap
    // actually expired: this runs on every aggTrade.
    const expired = this.firstIndexAfter(cutoff);
    if (expired > 0) this.buffer.splice(0, expired);
    if (this.gapIntervals.some((gap) => gap.endedAtMs < cutoff)) {
      const retainedGaps = this.gapIntervals.filter((gap) => gap.endedAtMs >= cutoff);
      this.gapIntervals.splice(0, this.gapIntervals.length, ...retainedGaps);
      this.gapKeys.clear();
      for (const gap of this.gapIntervals) this.gapKeys.add(gap.dedupeKey);
    }
    if (this.missingIdentityEventTimeMs !== null && this.missingIdentityEventTimeMs < cutoff)
      this.missingIdentityEventTimeMs = null;
  }

  private isCurrentWindowGapFree(requestedWindowMs: number): boolean {
    if (this.eventWatermarkMs === null) return true;
    if (
      this.continuityUncertain &&
      (this.coverageStartedAtMs === null ||
        this.eventWatermarkMs - this.coverageStartedAtMs < requestedWindowMs)
    )
      return false;
    const fromMs = this.eventWatermarkMs - requestedWindowMs;
    const inMemoryGap = this.gapIntervals.some(
      (gap) => gap.startedAtMs <= this.eventWatermarkMs! && gap.endedAtMs >= fromMs,
    );
    if (inMemoryGap) return false;
    if (
      [...this.pendingGaps.values()].some(
        (gap) =>
          gap.nextEvent.eventTime >= fromMs && gap.nextEvent.eventTime <= this.eventWatermarkMs!,
      )
    )
      return false;
    if (this.missingIdentityEventTimeMs !== null && this.missingIdentityEventTimeMs >= fromMs)
      return false;
    try {
      return !(this.hasPersistedGap?.(fromMs, this.eventWatermarkMs) ?? false);
    } catch {
      return false;
    }
  }
}
