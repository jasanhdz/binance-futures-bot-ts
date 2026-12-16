import { type Side } from '../../../shared/types';
import { type Logger } from '../../../observability/Logger';
import type { BenchmarkMarketData } from '../../../market-data/BenchmarkMarketData';
import { prepareClosedCandles } from '../../../market-data/CandleIntegrity';
import { type BtcContext } from './MicroBurstTypes';
import type { BtcCandleObservation, BtcReturnSet } from './MicroBurstBtcTypes';

const MAX_CANDLE_BUFFER = 120;
const STALE_THRESHOLD_MS = 120_000;
const MIN_CANDLES_FOR_RETURNS = 6;
const POLL_INTERVAL_MS = 60_000;

function computeReturn(current: number, past: number): number {
  if (!Number.isFinite(current) || !Number.isFinite(past) || past === 0) return 0;
  return (current - past) / past;
}

function computeDirection(ret3m: number): Side | 'NEUTRAL' {
  if (!Number.isFinite(ret3m)) return 'NEUTRAL';
  if (ret3m > 0.0001) return 'LONG';
  if (ret3m < -0.0001) return 'SHORT';
  return 'NEUTRAL';
}

function computeAcceleration(ret1m: number, ret3m: number): number {
  if (!Number.isFinite(ret1m) || !Number.isFinite(ret3m)) return 0;
  return ret1m - ret3m / 3;
}

export interface BtcMicroContextDeps {
  benchmark: BenchmarkMarketData;
  logger: Logger;
}

interface Clock {
  now(): number;
}

export class BtcMicroContextProvider {
  private readonly candleBuffer: BtcCandleObservation[] = [];
  private lastObservationMs = 0;
  private lastReceivedAtMs = 0;
  private lastEventAgeMs = 0;
  private lastDirection: Side | 'NEUTRAL' = 'NEUTRAL';
  private lastRet1m = 0;
  private lastRet3m = 0;
  private lastRet5m = 0;
  private lastAcceleration = 0;
  private running = false;
  private pollInFlight = false;
  private activePoll?: Promise<void>;
  private pollTimer: NodeJS.Timeout | null = null;
  private lifecycleVersion = 0;
  private exchangeClock?: { timestamp: number; receivedAt: number };
  private delayedRefreshes = 0;
  private retryBoundary = -1;
  private candleProvenance?: BtcContext['candleProvenance'];

  constructor(
    private readonly btcSymbol: string,
    private readonly deps: BtcMicroContextDeps,
    private readonly clock: Clock,
    private readonly maxBufferSize = MAX_CANDLE_BUFFER,
    private readonly staleThresholdMs = STALE_THRESHOLD_MS,
    private readonly pollIntervalMs = POLL_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    const lifecycleVersion = ++this.lifecycleVersion;
    void this.pollAndSchedule(lifecycleVersion);
  }

  stop(): void {
    this.running = false;
    this.lifecycleVersion++;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.candleBuffer.length = 0;
    this.lastObservationMs = 0;
    this.lastReceivedAtMs = 0;
    this.lastEventAgeMs = 0;
    this.lastDirection = 'NEUTRAL';
    this.lastRet1m = 0;
    this.lastRet3m = 0;
    this.lastRet5m = 0;
    this.lastAcceleration = 0;
    this.exchangeClock = undefined;
    this.delayedRefreshes = 0;
    this.retryBoundary = -1;
    this.candleProvenance = undefined;
  }

  pollCandles(): Promise<void> {
    if (this.activePoll) return this.activePoll;
    const poll = this.readCandles();
    this.activePoll = poll;
    void poll.finally(() => {
      if (this.activePoll === poll) this.activePoll = undefined;
    });
    return poll;
  }

  private async readCandles(): Promise<void> {
    if (this.pollInFlight) return;
    this.pollInFlight = true;
    const lifecycleVersion = this.lifecycleVersion;
    try {
      const series = await this.deps.benchmark.candles.getSeries('1m', 60);
      if (lifecycleVersion !== this.lifecycleVersion) return;
      const localReceivedAtMs = this.clock.now();
      this.candleProvenance = series.provenance;
      // A rejected refresh must not leave the previous assessment looking current.
      this.lastObservationMs = 0;
      this.candleBuffer.length = 0;
      if (series.health !== 'HEALTHY') return;
      if (series.symbol !== this.btcSymbol.toUpperCase()) return;
      const exchangeSnapshotTimeMs = series.exchangeSnapshotTimeMs;
      if (lifecycleVersion !== this.lifecycleVersion) return;
      if (exchangeSnapshotTimeMs === null || !Number.isFinite(exchangeSnapshotTimeMs)) return;
      this.exchangeClock = {
        timestamp: exchangeSnapshotTimeMs,
        receivedAt: series.exchangeSampleReceivedAtMs ?? localReceivedAtMs,
      };

      const prepared = prepareClosedCandles(
        series.candles,
        60_000,
        exchangeSnapshotTimeMs,
        this.staleThresholdMs,
      );
      if (prepared.reasons.length > 0) {
        this.deps.logger.warn('btc_candle_integrity_rejected', { reasons: prepared.reasons });
        return;
      }
      for (const candle of prepared.candles.slice(-this.maxBufferSize)) {
        const obs: BtcCandleObservation = {
          close: candle.close,
          closeTime: candle.closeTime,
          openTime: candle.openTime,
        };
        this.candleBuffer.push(obs);
      }

      const returns = this.computeReturns(exchangeSnapshotTimeMs);
      if (returns) {
        this.lastObservationMs = returns.observedAtMs;
        this.lastReceivedAtMs = localReceivedAtMs;
        this.lastEventAgeMs = exchangeSnapshotTimeMs - returns.observedAtMs;
        this.lastDirection = returns.direction;
        this.lastRet1m = returns.ret1m;
        this.lastRet3m = returns.ret3m;
        this.lastRet5m = returns.ret5m;
        this.lastAcceleration = returns.acceleration;
      }
    } catch (err) {
      this.deps.logger.error('BtcMicroContextProvider poll failed', {
        error: String(err),
      });
    } finally {
      this.pollInFlight = false;
    }
  }

  getBtcContext(): BtcContext | undefined {
    if (this.candleBuffer.length < MIN_CANDLES_FOR_RETURNS) return undefined;
    if (this.lastObservationMs === 0) return undefined;

    const now = this.clock.now();
    const receivedAge = now - this.lastReceivedAtMs;
    if (
      !Number.isFinite(receivedAge) ||
      receivedAge < 0 ||
      Math.max(now - this.lastObservationMs, receivedAge + this.lastEventAgeMs) >
        this.staleThresholdMs
    )
      return undefined;

    return {
      ret1m: this.lastRet1m,
      ret3m: this.lastRet3m,
      ret5m: this.lastRet5m,
      acceleration: this.lastAcceleration,
      conflictFlag: false,
      direction: this.lastDirection,
      observedAtMs: this.lastObservationMs,
      receivedAtMs: this.lastReceivedAtMs,
      candleProvenance: this.candleProvenance,
    };
  }

  getBufferedCandles(): ReadonlyArray<BtcCandleObservation> {
    return this.candleBuffer;
  }

  getFreshness(freshnessMaxMs: number): {
    receiveAgeMs: number | null;
    eventAgeLowerBoundMs: number | null;
    receiveClock: 'LOCAL_WALL';
    eventClock: 'EXCHANGE_SAMPLE_ADVANCED_BY_LOCAL_ELAPSED';
    uncertaintyMs: null;
    microEligibility: 'INELIGIBLE' | 'REQUIRES_EVALUATION_CLOCK';
  } {
    const now = this.clock.now();
    const receiveAgeMs = this.lastObservationMs ? now - this.lastReceivedAtMs : null;
    const eventAgeLowerBoundMs =
      this.lastObservationMs && this.exchangeClock
        ? this.exchangeClock.timestamp +
          Math.max(0, now - this.exchangeClock.receivedAt) -
          this.lastObservationMs
        : null;
    return {
      receiveAgeMs,
      eventAgeLowerBoundMs,
      receiveClock: 'LOCAL_WALL',
      eventClock: 'EXCHANGE_SAMPLE_ADVANCED_BY_LOCAL_ELAPSED',
      uncertaintyMs: null,
      microEligibility:
        receiveAgeMs === null ||
        receiveAgeMs < 0 ||
        receiveAgeMs > freshnessMaxMs ||
        eventAgeLowerBoundMs === null ||
        eventAgeLowerBoundMs < 0 ||
        eventAgeLowerBoundMs > freshnessMaxMs
          ? 'INELIGIBLE'
          : 'REQUIRES_EVALUATION_CLOCK',
    };
  }

  getCandleRequestDiagnostics(): ReadonlyArray<Record<string, unknown>> {
    return this.deps.benchmark.candles.getCandleRequestDiagnostics?.() ?? [];
  }

  private async pollAndSchedule(lifecycleVersion: number): Promise<void> {
    if (this.activePoll) {
      await this.activePoll;
      if (!this.running || lifecycleVersion !== this.lifecycleVersion) return;
    }
    await this.pollCandles();
    if (!this.running || lifecycleVersion !== this.lifecycleVersion) return;
    const localNow = this.clock.now();
    const exchangeNow = this.exchangeClock
      ? this.exchangeClock.timestamp + Math.max(0, localNow - this.exchangeClock.receivedAt)
      : localNow;
    // Refresh at the candle boundary, not one minute after a variable-latency response.
    // Allow publication time; retry briefly if the exchange still returned the old bar.
    const phase = ((exchangeNow % this.pollIntervalMs) + this.pollIntervalMs) % this.pollIntervalMs;
    const boundaryDelay = this.pollIntervalMs - phase + 250;
    const delayed =
      !this.lastObservationMs || exchangeNow - this.lastObservationMs >= this.pollIntervalMs;
    const boundary = Math.floor(exchangeNow / this.pollIntervalMs);
    if (boundary !== this.retryBoundary) {
      this.retryBoundary = boundary;
      this.delayedRefreshes = 0;
    }
    const retry = delayed && this.delayedRefreshes < 3;
    const retryDelay = 1_000 * 2 ** this.delayedRefreshes;
    if (retry) this.delayedRefreshes++;
    const delay = retry ? Math.min(retryDelay, boundaryDelay) : boundaryDelay;
    this.pollTimer = setTimeout(() => {
      void this.pollAndSchedule(lifecycleVersion);
    }, delay);
  }

  private computeReturns(nowMs: number): BtcReturnSet | null {
    const closed = this.candleBuffer.filter((c) => c.closeTime <= nowMs);
    if (closed.length < MIN_CANDLES_FOR_RETURNS) return null;

    const latest = closed[closed.length - 1];
    if (!latest) return null;

    const currentPrice = latest.close;
    if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;

    const findCandleBefore = (targetCloseTime: number): BtcCandleObservation | null => {
      for (let i = closed.length - 1; i >= 0; i--) {
        if (closed[i].closeTime <= targetCloseTime) return closed[i];
      }
      return null;
    };

    const ret1m = (() => {
      const candle1mAgo = findCandleBefore(latest.closeTime - 60_000);
      if (!candle1mAgo) return 0;
      return computeReturn(currentPrice, candle1mAgo.close);
    })();

    const ret3m = (() => {
      const candle3mAgo = findCandleBefore(latest.closeTime - 180_000);
      if (!candle3mAgo) return 0;
      return computeReturn(currentPrice, candle3mAgo.close);
    })();

    const ret5m = (() => {
      const candle5mAgo = findCandleBefore(latest.closeTime - 300_000);
      if (!candle5mAgo) return 0;
      return computeReturn(currentPrice, candle5mAgo.close);
    })();

    const acceleration = computeAcceleration(ret1m, ret3m);
    const direction = computeDirection(ret3m);

    return {
      ret1m,
      ret3m,
      ret5m,
      acceleration,
      direction,
      observedAtMs: latest.closeTime,
    };
  }
}
