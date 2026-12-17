import { copyObservation } from '../observability/BoundedObservationQueue';
import { type Logger } from '../observability/Logger';
import {
  type BinanceDepthDiffEvent,
  type BinanceDepthSnapshot,
  type OrderBookDepthLevel,
  type OrderBookHealth,
  type OrderBookPort,
  type OrderBookSnapshot,
  type OrderBookState,
  DEFAULT_BOOK_MAX_LEVELS_PER_SIDE,
  MIN_BOOK_MAX_LEVELS_PER_SIDE,
  ORDER_BOOK_FEATURE_DEPTH,
  ORDER_BOOK_SNAPSHOT_DEPTH,
  type TemporalOrderBookObservation,
} from './MarketData';
import { OrderBookSide } from './OrderBookSide';

const MAX_FEATURE_DEPTH_LEVELS = ORDER_BOOK_FEATURE_DEPTH;
const TEMPORAL_OBSERVATION_COPY_LIMITS = { maxBytes: 4_096, maxNodes: 32, maxDepth: 2 };
const STALE_THRESHOLD_MS = 10_000;
const MAX_DIFF_BUFFER_SIZE = 500;
const RESYNC_BASE_BACKOFF_MS = 100;
const RESYNC_MAX_BACKOFF_MS = 5_000;

export interface SnapshotSource {
  getSnapshot(symbol: string, levels: number): Promise<BinanceDepthSnapshot>;
}

export interface DiffSource {
  onDiff(symbol: string, callback: (event: BinanceDepthDiffEvent) => void): () => void;
}

export interface Clock {
  now(): number;
}

function isUpdateId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseLevel(priceStr: string, qtyStr: string): OrderBookDepthLevel | null {
  const price = Number(priceStr);
  const qty = Number(qtyStr);
  return Number.isFinite(price) && price > 0 && Number.isFinite(qty) && qty >= 0
    ? { price, qty }
    : null;
}

function validateDiff(event: BinanceDepthDiffEvent): boolean {
  return (
    isUpdateId(event.U) &&
    isUpdateId(event.u) &&
    isUpdateId(event.pu) &&
    event.U <= event.u &&
    isTimestamp(event.E) &&
    isTimestamp(event.T) &&
    isTimestamp(event.receivedAtMs) &&
    Array.isArray(event.bids) &&
    Array.isArray(event.asks) &&
    [...event.bids, ...event.asks].every(
      (level) =>
        Array.isArray(level) && level.length === 2 && parseLevel(level[0], level[1]) !== null,
    )
  );
}

function applyDiff(book: OrderBookSide, levels: [string, string][]): void {
  for (const [priceStr, qtyStr] of levels) {
    const level = parseLevel(priceStr, qtyStr)!;
    book.set(level.price, level.qty);
  }
  book.trimIfNeeded();
}

function parseSnapshotSide(levels: [string, string][]): OrderBookDepthLevel[] | null {
  const parsed: OrderBookDepthLevel[] = [];
  for (const [price, qty] of levels) {
    const level = parseLevel(price, qty);
    if (!level) return null;
    parsed.push(level);
  }
  return parsed;
}

export interface SynchronizedOrderBookDeps {
  snapshotSource: SnapshotSource;
  diffSource: DiffSource;
  logger: Logger;
  clock: Clock;
  /** Retained for existing runtime construction; receive-time is used instead. */
  getServerTime?: () => Promise<number>;
  /**
   * `market_data.book_max_levels_per_side`: price levels kept per side (nearest the touch).
   * Must leave headroom over ORDER_BOOK_FEATURE_DEPTH, the deepest level any consumer reads.
   */
  maxLevelsPerSide?: number;
}

export class SynchronizedOrderBook implements OrderBookPort {
  private readonly maxLevelsPerSide: number;
  private bidBook: OrderBookSide;
  private askBook: OrderBookSide;
  private diffBuffer: BinanceDepthDiffEvent[] = [];
  private lastUpdateId = 0;
  private health: OrderBookHealth = 'UNAVAILABLE';
  private observedAtMs = 0;
  private lastSyncAtMs = 0;
  private lastDiffAtMs = 0;
  private gapCount = 0;
  private resyncCount = 0;
  private lastRecoveryLatencyMs: number | null = null;
  private isSyncing = false;
  private resyncRequested = false;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  private resyncFailureStreak = 0;
  private temporalHistory: TemporalOrderBookObservation[] = [];
  private diffUnsubscribe: (() => void) | null = null;
  private lifecycleGeneration = 0;
  private awaitingBridge = false;
  private recoveryStartedAtMs = 0;
  private localProcessGenerationId: string | null = null;
  private localConnectionGeneration = 0;
  private localLastAppliedConnectionGeneration: number | null = null;
  private localReceivedSequence = 0;
  private localLastAppliedReceiveSequence: number | null = null;
  private localAppliedStateVersion = 0;
  private localReceivedMonotonicAtMs: number | null = null;
  private localAppliedMonotonicAtMs: number | null = null;
  private latestSnapshotSync: {
    requestedAtMs: number;
    snapshotReceivedAtMs: number;
    snapshotLastUpdateId: number;
    bufferLengthBefore: number;
    bufferLengthAfter: number;
    bufferProcessGenerationId: string | null;
    bufferFirstReceiveSequence: number | null;
    bufferLastReceiveSequence: number | null;
  } | null = null;

  constructor(
    private readonly symbol: string,
    private readonly deps: SynchronizedOrderBookDeps,
    private readonly maxDiffBuffer = MAX_DIFF_BUFFER_SIZE,
    private readonly staleThresholdMs = STALE_THRESHOLD_MS,
  ) {
    const maxLevels = deps.maxLevelsPerSide ?? DEFAULT_BOOK_MAX_LEVELS_PER_SIDE;
    if (!Number.isSafeInteger(maxLevels) || maxLevels < MIN_BOOK_MAX_LEVELS_PER_SIDE)
      throw new Error(
        `maxLevelsPerSide must be an integer >= ${MIN_BOOK_MAX_LEVELS_PER_SIDE} (consumers read ${ORDER_BOOK_FEATURE_DEPTH} levels)`,
      );
    this.maxLevelsPerSide = maxLevels;
    this.bidBook = new OrderBookSide('BID', maxLevels);
    this.askBook = new OrderBookSide('ASK', maxLevels);
  }

  start(): void {
    if (this.diffUnsubscribe) return;
    this.lifecycleGeneration++;
    this.diffUnsubscribe = this.deps.diffSource.onDiff(this.symbol, (event) =>
      this.handleDiff(event),
    );
    void this.syncFromSnapshot();
  }

  stop(): void {
    this.lifecycleGeneration++;
    this.isSyncing = false;
    if (this.resyncTimer) clearTimeout(this.resyncTimer);
    this.resyncTimer = null;
    this.resyncRequested = false;
    this.diffUnsubscribe?.();
    this.diffUnsubscribe = null;
    this.bidBook.clear();
    this.askBook.clear();
    this.diffBuffer = [];
    this.health = 'UNAVAILABLE';
    this.awaitingBridge = false;
  }

  getState(): OrderBookState {
    return {
      bids: this.bidBook.top(MAX_FEATURE_DEPTH_LEVELS),
      asks: this.askBook.top(MAX_FEATURE_DEPTH_LEVELS),
      lastUpdateId: this.lastUpdateId,
      health: this.health,
      observedAtMs: this.observedAtMs,
      lastSyncAtMs: this.lastSyncAtMs,
      lastDiffAtMs: this.lastDiffAtMs,
      gapCount: this.gapCount,
      resyncCount: this.resyncCount,
      lastRecoveryLatencyMs: this.lastRecoveryLatencyMs,
      localCausality: this.getLocalCausalityWatermark(),
    };
  }

  /** Retained price levels per side (diagnostics and benchmarks). */
  getLevelCounts(): { bids: number; asks: number } {
    return { bids: this.bidBook.size, asks: this.askBook.size };
  }

  getHealth(): OrderBookHealth {
    if (
      (this.health === 'HEALTHY' || this.health === 'UNSYNCED') &&
      this.deps.clock.now() - this.observedAtMs > this.staleThresholdMs
    ) {
      this.health = 'STALE';
      void this.syncFromSnapshot();
    }
    return this.health;
  }

  getSnapshot(): OrderBookSnapshot | undefined {
    if (this.getHealth() !== 'HEALTHY') return undefined;
    const bidDepth = this.bidBook.top(MAX_FEATURE_DEPTH_LEVELS);
    const askDepth = this.askBook.top(MAX_FEATURE_DEPTH_LEVELS);
    if (!bidDepth.length || !askDepth.length) {
      this.invalidate('ANOMALOUS', 'empty order-book snapshot');
      return undefined;
    }
    return {
      bidDepth,
      askDepth,
      observedAtMs: this.observedAtMs,
      status: 'HEALTHY',
      lastUpdateId: this.lastUpdateId,
      temporalHistory: [...this.temporalHistory],
      localCausality: this.getLocalCausalityWatermark(),
    };
  }

  private handleDiff(event: BinanceDepthDiffEvent): void {
    this.noteLocalReceive(event);
    if (!validateDiff(event)) {
      this.desync('malformed diff-depth event');
      return;
    }
    if (this.isSyncing || this.health === 'UNAVAILABLE' || this.health === 'ANOMALOUS') {
      this.buffer(event);
      return;
    }
    if (this.health === 'UNSYNCED' || this.health === 'STALE') {
      if (this.awaitingBridge && this.health === 'UNSYNCED') {
        if (event.u < this.lastUpdateId) return;
        if (!(event.U <= this.lastUpdateId && this.lastUpdateId <= event.u)) {
          this.desync('snapshot bridge missing', event);
          return;
        }
        this.awaitingBridge = false;
        this.apply(event);
        if (this.getState().health === 'HEALTHY' && this.recoveryStartedAtMs > 0) {
          this.resyncFailureStreak = 0;
          this.lastRecoveryLatencyMs = this.deps.clock.now() - this.recoveryStartedAtMs;
          this.deps.logger.info('market_data_order_book_resynchronized', {
            symbol: this.symbol,
            requestedAtMs: this.recoveryStartedAtMs,
            recoveredAtMs: this.deps.clock.now(),
            recoveryLatencyMs: this.lastRecoveryLatencyMs,
            snapshotLastUpdateId: this.lastUpdateId,
            finalUpdateId: this.lastUpdateId,
            bufferedEvents: 0,
            bridge: true,
          });
        }
        this.logSnapshotSynchronized(true);
        return;
      }
      this.buffer(event);
      if (!this.resyncTimer) void this.syncFromSnapshot();
      return;
    }
    if (this.health !== 'HEALTHY') return;
    if (event.u <= this.lastUpdateId) return; // stale/duplicate event
    if (event.pu !== this.lastUpdateId) {
      this.desync('diff-depth predecessor mismatch', event);
      return;
    }
    this.apply(event);
  }

  private buffer(event: BinanceDepthDiffEvent): void {
    if (this.diffBuffer.length >= this.maxDiffBuffer) {
      this.desync('diff-depth buffer overflow', event);
      return;
    }
    this.diffBuffer.push(event);
  }

  private async syncFromSnapshot(): Promise<void> {
    if (this.isSyncing || !this.diffUnsubscribe) return;
    const generation = this.lifecycleGeneration;
    const requestedAtMs = this.deps.clock.now();
    const bufferLengthBefore = this.diffBuffer.length;
    this.isSyncing = true;
    this.awaitingBridge = false;
    try {
      const snapshot = await this.deps.snapshotSource.getSnapshot(
        this.symbol,
        ORDER_BOOK_SNAPSHOT_DEPTH,
      );
      const bufferCausality = this.getDiffBufferCausalRange();
      this.latestSnapshotSync = {
        requestedAtMs,
        snapshotReceivedAtMs: snapshot.receivedAtMs ?? this.deps.clock.now(),
        snapshotLastUpdateId: snapshot.lastUpdateId,
        bufferLengthBefore,
        bufferLengthAfter: this.diffBuffer.length,
        ...bufferCausality,
      };
      this.deps.logger.info('market_data_order_book_snapshot_received', {
        symbol: this.symbol,
        requestedAtMs,
        receivedAtMs: this.deps.clock.now(),
        snapshotLastUpdateId: snapshot.lastUpdateId,
        bufferLengthBefore,
        bufferLengthAfter: this.diffBuffer.length,
        ...bufferCausality,
      });
      if (generation !== this.lifecycleGeneration || !this.diffUnsubscribe) return;
      if (!isUpdateId(snapshot.lastUpdateId) || !this.loadSnapshot(snapshot)) {
        this.invalidate('ANOMALOUS', 'invalid order-book snapshot');
        return;
      }
      this.lastUpdateId = snapshot.lastUpdateId;
      this.lastSyncAtMs = snapshot.receivedAtMs ?? this.deps.clock.now();
      this.observedAtMs = this.lastSyncAtMs;
      this.localAppliedStateVersion++;
      this.localLastAppliedConnectionGeneration = null;
      this.localLastAppliedReceiveSequence = null;
      this.localAppliedMonotonicAtMs = performance.now();
      this.lastDiffAtMs = 0;
      this.temporalHistory = [];

      const snapshotUpdateId = this.lastUpdateId;
      const buffered = this.diffBuffer.filter((event) => event.u >= snapshotUpdateId);
      this.diffBuffer = [];
      if (!buffered.length) {
        this.health = 'UNSYNCED';
        // REST may finish before the next websocket diff. Keep this snapshot as the bridge anchor.
        this.awaitingBridge = true;
        return;
      }
      {
        const first = buffered[0];
        // USD-M requires U <= snapshot lastUpdateId <= u, including equality.
        if (!(first.U <= this.lastUpdateId && this.lastUpdateId <= first.u)) {
          this.desync('snapshot bridge missing', first);
          return;
        }
        this.apply(first);
        if (this.health !== 'HEALTHY') return;
        for (let index = 1; index < buffered.length; index++) {
          const event = buffered[index];
          if (event.u <= this.lastUpdateId) continue;
          if (event.pu !== this.lastUpdateId) {
            this.desync('buffered diff-depth predecessor mismatch', event);
            return;
          }
          this.apply(event);
          if (this.health !== 'HEALTHY') return;
        }
      }
      if (!this.isBookValid()) {
        this.invalidate('ANOMALOUS', 'invalid order-book after snapshot bridge');
        return;
      }
      this.health = 'HEALTHY';
      this.logSnapshotSynchronized(false);
      this.resyncFailureStreak = 0;
      if (this.recoveryStartedAtMs > 0) {
        this.lastRecoveryLatencyMs = this.deps.clock.now() - this.recoveryStartedAtMs;
        this.deps.logger.info('market_data_order_book_resynchronized', {
          symbol: this.symbol,
          requestedAtMs,
          recoveredAtMs: this.deps.clock.now(),
          recoveryLatencyMs: this.lastRecoveryLatencyMs,
          snapshotLastUpdateId: snapshotUpdateId,
          finalUpdateId: this.lastUpdateId,
          bufferedEvents: buffered.length,
        });
      }
    } catch (error) {
      if (generation !== this.lifecycleGeneration || !this.diffUnsubscribe) return;
      this.invalidate('UNAVAILABLE', 'snapshot request failed');
      this.deps.logger.error('market_data_order_book_snapshot_failed', {
        symbol: this.symbol,
        error: String(error),
      });
    } finally {
      // A superseded sync must leave the newer generation's state alone (and its
      // errors are moot), so returning from finally is intentional here.
      // eslint-disable-next-line no-unsafe-finally
      if (generation !== this.lifecycleGeneration) return;
      this.isSyncing = false;
      if (this.resyncRequested) {
        this.resyncRequested = false;
        this.scheduleResync();
      }
    }
  }

  private loadSnapshot(snapshot: BinanceDepthSnapshot): boolean {
    if (
      !Array.isArray(snapshot.bids) ||
      !Array.isArray(snapshot.asks) ||
      (snapshot.receivedAtMs !== undefined && !isTimestamp(snapshot.receivedAtMs))
    )
      return false;
    const bidLevels = parseSnapshotSide(snapshot.bids);
    const askLevels = parseSnapshotSide(snapshot.asks);
    if (!bidLevels || !askLevels) return false;
    const bids = new OrderBookSide('BID', this.maxLevelsPerSide);
    const asks = new OrderBookSide('ASK', this.maxLevelsPerSide);
    // A snapshot that filled the requested depth says nothing about prices beyond it.
    bids.load(bidLevels, snapshot.bids.length >= ORDER_BOOK_SNAPSHOT_DEPTH);
    asks.load(askLevels, snapshot.asks.length >= ORDER_BOOK_SNAPSHOT_DEPTH);
    if (!bids.size || !asks.size || !this.isBookValid(bids, asks)) return false;
    this.bidBook = bids;
    this.askBook = asks;
    return true;
  }

  private apply(event: BinanceDepthDiffEvent): void {
    applyDiff(this.bidBook, event.bids);
    applyDiff(this.askBook, event.asks);
    this.lastUpdateId = event.u;
    if (
      event.localCausality &&
      event.localCausality.processGenerationId === this.localProcessGenerationId
    ) {
      this.localAppliedStateVersion++;
      this.localLastAppliedConnectionGeneration = event.localCausality.connectionGeneration;
      this.localLastAppliedReceiveSequence = event.localCausality.receiveSequence;
      this.localAppliedMonotonicAtMs = performance.now();
    }
    this.lastDiffAtMs = event.receivedAtMs;
    this.observedAtMs = event.receivedAtMs;
    if (!this.isBookValid()) {
      this.invalidate('ANOMALOUS', 'crossed or empty book after diff-depth apply');
      return;
    }
    if (!this.hasKnownConsumedDepth()) {
      this.desync('consumed depth reached trimmed price levels');
      return;
    }
    this.health = 'HEALTHY';
    this.recordTemporalObservation();
  }

  private noteLocalReceive(event: BinanceDepthDiffEvent): void {
    const stamp = event.localCausality;
    if (!stamp) return;
    if (stamp.processGenerationId !== this.localProcessGenerationId) {
      const firstObservedGeneration = this.localProcessGenerationId === null;
      this.localProcessGenerationId = stamp.processGenerationId;
      this.localConnectionGeneration = stamp.connectionGeneration;
      this.localReceivedSequence = 0;
      this.localLastAppliedConnectionGeneration = null;
      this.localLastAppliedReceiveSequence = null;
      if (!firstObservedGeneration) this.localAppliedStateVersion = 0;
      this.localReceivedMonotonicAtMs = null;
      this.localAppliedMonotonicAtMs = null;
    }
    if (stamp.connectionGeneration !== this.localConnectionGeneration) {
      this.localConnectionGeneration = stamp.connectionGeneration;
    }
    this.localReceivedSequence = Math.max(this.localReceivedSequence, stamp.receiveSequence);
    this.localReceivedMonotonicAtMs = stamp.receivedMonotonicAtMs;
  }

  private getLocalCausalityWatermark() {
    if (!this.localProcessGenerationId) return null;
    return Object.freeze({
      schemaVersion: 1 as const,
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

  private getDiffBufferCausalRange(): {
    bufferProcessGenerationId: string | null;
    bufferFirstReceiveSequence: number | null;
    bufferLastReceiveSequence: number | null;
  } {
    const stamps = this.diffBuffer
      .map((event) => event.localCausality)
      .filter((stamp): stamp is NonNullable<typeof stamp> => stamp !== undefined);
    const processGenerationId = stamps[0]?.processGenerationId ?? null;
    if (
      stamps.length !== this.diffBuffer.length ||
      !processGenerationId ||
      stamps.some((stamp) => stamp.processGenerationId !== processGenerationId)
    )
      return {
        bufferProcessGenerationId: null,
        bufferFirstReceiveSequence: null,
        bufferLastReceiveSequence: null,
      };
    return {
      bufferProcessGenerationId: processGenerationId,
      bufferFirstReceiveSequence: stamps[0].receiveSequence,
      bufferLastReceiveSequence: stamps[stamps.length - 1].receiveSequence,
    };
  }

  private logSnapshotSynchronized(bridgeOnly: boolean): void {
    const sync = this.latestSnapshotSync;
    if (!sync || this.health !== 'HEALTHY') return;
    const synchronizedAtMonotonicMs = performance.now();
    this.deps.logger.info('market_data_order_book_snapshot_synchronized', {
      symbol: this.symbol,
      ...sync,
      synchronizedAtMs: this.deps.clock.now(),
      synchronizedAtMonotonicMs,
      finalUpdateId: this.lastUpdateId,
      localCausality: this.getLocalCausalityWatermark(),
      bridgeOnly,
    });
    this.latestSnapshotSync = null;
  }

  private isBookValid(
    bidBook: OrderBookSide = this.bidBook,
    askBook: OrderBookSide = this.askBook,
  ): boolean {
    const bestBid = bidBook.bestPrice();
    const bestAsk = askBook.bestPrice();
    return bestBid !== null && bestAsk !== null && bestBid < bestAsk;
  }

  /**
   * Trimming (or a truncated snapshot) leaves prices beyond the dropped levels unknown. The
   * levels consumers read must all lie inside the known region; otherwise resynchronize.
   */
  private hasKnownConsumedDepth(): boolean {
    return (
      this.bidBook.hasKnownDepth(MAX_FEATURE_DEPTH_LEVELS) &&
      this.askBook.hasKnownDepth(MAX_FEATURE_DEPTH_LEVELS)
    );
  }

  private desync(reason: string, event?: Partial<BinanceDepthDiffEvent>): void {
    this.invalidate('UNSYNCED', reason);
    if (event) {
      this.deps.logger.warn('market_data_order_book_sequence_break', {
        symbol: this.symbol,
        reason,
        eventU: event.U,
        eventu: event.u,
        eventPu: event.pu,
        lastUpdateId: this.lastUpdateId,
        bufferLength: this.diffBuffer.length,
        observedAtMs: event.receivedAtMs,
      });
    }
  }

  private invalidate(health: OrderBookHealth, reason: string): void {
    this.awaitingBridge = false;
    const alreadyRecovering = this.resyncRequested || this.resyncTimer !== null;
    if (!alreadyRecovering) this.gapCount++;
    this.health = health;
    this.bidBook.clear();
    this.askBook.clear();
    this.diffBuffer = [];
    this.temporalHistory = [];
    if (!alreadyRecovering) {
      this.resyncCount++;
      this.recoveryStartedAtMs = this.deps.clock.now();
      this.deps.logger.warn('market_data_order_book_desynchronized', {
        symbol: this.symbol,
        reason,
        gapCount: this.gapCount,
      });
    }
    if (this.isSyncing) this.resyncRequested = true;
    else this.scheduleResync();
  }

  private scheduleResync(): void {
    if (this.resyncTimer || this.isSyncing || !this.diffUnsubscribe) return;
    const delay = Math.min(
      RESYNC_MAX_BACKOFF_MS,
      RESYNC_BASE_BACKOFF_MS * 2 ** this.resyncFailureStreak,
    );
    this.resyncFailureStreak++;
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      void this.syncFromSnapshot();
    }, delay);
    this.resyncTimer.unref?.();
  }

  private recordTemporalObservation(): void {
    const bidTop5Qty = this.bidBook.topQty(5);
    const askTop5Qty = this.askBook.topQty(5);
    const bestBid = this.bidBook.bestPrice()!;
    const bestAsk = this.askBook.bestPrice()!;
    const totalQty = bidTop5Qty + askTop5Qty;
    const observation: TemporalOrderBookObservation = {
      observedAtMs: this.observedAtMs,
      signedTopOfBookImbalance: totalQty > 0 ? (bidTop5Qty - askTop5Qty) / totalQty : 0,
      topOfBookImbalance: totalQty > 0 ? Math.abs(bidTop5Qty - askTop5Qty) / totalQty : 0,
      bestBidQty: this.bidBook.bestQty(),
      bestAskQty: this.askBook.bestQty(),
      bidTop5Qty,
      askTop5Qty,
      spreadBps: ((bestAsk - bestBid) / bestBid) * 10_000,
    };
    // Stored as an owned frozen copy: every snapshot consumer deep-copies the whole history
    // (copyObservation), and owned entries are reused by reference instead of re-visited.
    this.temporalHistory.push(copyObservation(observation, TEMPORAL_OBSERVATION_COPY_LIMITS).value);
    if (this.temporalHistory.length > this.maxDiffBuffer) this.temporalHistory.shift();
  }
}
