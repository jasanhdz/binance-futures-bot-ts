import { describe, expect, it } from 'vitest';
import { type Candle } from '../../../shared/types';
import {
  type MicroBurstContextBuilderDeps,
  buildMicroBurstContext,
  filterClosedCandles,
} from './MicroBurstContextBuilder';
import { type BtcContext, type OrderBookSnapshot } from './MicroBurstTypes';
import { MarketDataCandleProvider } from '../../../market-data/MarketDataCandleProvider';

const SNAPSHOT_AT_MS = 1_700_000_000_000;

function candlesEndingAt(count: number, intervalMs: number, endAtMs: number): Candle[] {
  return Array.from({ length: count }, (_, index) => {
    const closeTime = endAtMs - (count - index - 1) * intervalMs;
    const close = 100 + index * 0.01;
    return {
      openTime: closeTime - intervalMs + 1,
      timestamp: closeTime - intervalMs + 1,
      open: close - 0.01,
      high: close + 0.05,
      low: close - 0.05,
      close,
      volume: 1_000 + index,
      buyVolume: 500,
      closeTime,
    };
  });
}

function healthyBook(overrides: Partial<OrderBookSnapshot> = {}): OrderBookSnapshot {
  return {
    bidDepth: [
      { price: 100, qty: 10 },
      { price: 99.9, qty: 10 },
    ],
    askDepth: [
      { price: 100.05, qty: 10 },
      { price: 100.1, qty: 10 },
    ],
    observedAtMs: SNAPSHOT_AT_MS - 1_000,
    status: 'HEALTHY',
    lastUpdateId: 123,
    ...overrides,
  };
}

function healthyBtc(overrides: Partial<BtcContext> = {}): BtcContext {
  return {
    ret1m: 0,
    ret3m: 0,
    ret5m: 0,
    acceleration: 0,
    conflictFlag: false,
    direction: 'NEUTRAL',
    observedAtMs: SNAPSHOT_AT_MS - 1_000,
    receivedAtMs: SNAPSHOT_AT_MS - 1_000,
    ...overrides,
  };
}

function depsWith(
  candleSets: Record<'1m' | '3m' | '5m', Candle[]>,
  book: OrderBookSnapshot | undefined = healthyBook(),
  btc: BtcContext | null = healthyBtc(),
): MicroBurstContextBuilderDeps {
  return {
    candles: {
      getCandles: async (_symbol, interval) => candleSets[interval as keyof typeof candleSets],
    },
    book: { getDepthSnapshot: () => book },
    btc: { getBtcContext: () => btc ?? undefined },
  };
}

function freshCandleSets(): Record<'1m' | '3m' | '5m', Candle[]> {
  return {
    '1m': candlesEndingAt(40, 60_000, SNAPSHOT_AT_MS),
    '3m': candlesEndingAt(25, 180_000, SNAPSHOT_AT_MS),
    '5m': candlesEndingAt(20, 300_000, SNAPSHOT_AT_MS),
  };
}

describe('MicroBurstContextBuilder deterministic causal contract', () => {
  it('uses Candle.closeTime inclusively to filter closed candles', () => {
    const candles = candlesEndingAt(3, 60_000, SNAPSHOT_AT_MS + 60_000);
    expect(filterClosedCandles(candles, SNAPSHOT_AT_MS).map((item) => item.closeTime)).toEqual([
      SNAPSHOT_AT_MS - 60_000,
      SNAPSHOT_AT_MS,
    ]);
  });

  it('keeps Micro shared-contract REST semantics distinct from shared provider server-time classification', async () => {
    const raw = candlesEndingAt(3, 60_000, SNAPSHOT_AT_MS);
    const microClosed = filterClosedCandles(raw, SNAPSHOT_AT_MS);
    const sharedProvider = new MarketDataCandleProvider(
      {
        getServerTime: async () => SNAPSHOT_AT_MS - 1,
        getCandles: async () => raw,
      },
      { now: () => SNAPSHOT_AT_MS },
    );
    const sharedSeries = await sharedProvider.getSeries('ETHUSDT', '1m', 3);

    expect(microClosed).toHaveLength(3);
    expect(sharedSeries.candles[sharedSeries.candles.length - 1]?.status).toBe('OPEN');
    expect(sharedSeries.provenance?.classificationExchangeTimeMs).toBe(SNAPSHOT_AT_MS - 1);
  });

  it('produces the same context for the same snapshot and snapshotAtMs', async () => {
    const deps = depsWith(freshCandleSets());
    const first = await buildMicroBurstContext('ETHUSDT', deps, { snapshotAtMs: SNAPSHOT_AT_MS });
    const second = await buildMicroBurstContext('ETHUSDT', deps, { snapshotAtMs: SNAPSHOT_AT_MS });
    expect(first).toEqual(second);
  });

  it('captures the local state versions consumed by the context and rejects mixed process generations', async () => {
    const causal = (processGenerationId: string, receiveSequence: number) => ({
      schemaVersion: 1 as const,
      processGenerationId,
      connectionGeneration: 1,
      receivedSequence: receiveSequence,
      lastAppliedConnectionGeneration: 1,
      lastAppliedReceiveSequence: receiveSequence,
      appliedStateVersion: receiveSequence,
      receivedMonotonicAtMs: receiveSequence * 10,
      appliedMonotonicAtMs: receiveSequence * 10,
    });
    const deps = depsWith(
      freshCandleSets(),
      healthyBook({ localCausality: causal('process-a', 7) }),
    );
    deps.aggTradeFlow = {
      getTakerFlow: () => ({
        buyVolume: 10,
        sellVolume: 5,
        netTakerVolume: 5,
        tradeCount: 2,
        requestedWindowMs: 300_000,
        observedWindowMs: 300_000,
        observedSampleCount: 2,
        eventWatermarkMs: SNAPSHOT_AT_MS,
        capacityTruncated: false,
        coverageStartedAtMs: SNAPSHOT_AT_MS - 300_000,
        continuityUncertain: false,
        pendingGapCount: 0,
        confirmedGapCount: 0,
        windowComplete: true,
        gapFree: true,
        localCausality: causal('process-a', 9),
      }),
    };

    const aligned = await buildMicroBurstContext('ETHUSDT', deps, {
      snapshotAtMs: SNAPSHOT_AT_MS,
      localNowAtMs: SNAPSHOT_AT_MS,
      timingClock: { localNow: () => SNAPSHOT_AT_MS, monotonicNow: () => 100 },
    });
    expect(aligned.inputSources?.timing).toMatchObject({
      localCausalContext: {
        processGenerationId: 'process-a',
        sourceGenerationsConsistent: true,
        sources: {
          depth: { receivedSequence: 7, appliedStateVersion: 7 },
          aggTrade: { receivedSequence: 9, appliedStateVersion: 9 },
        },
      },
    });

    deps.book = { getDepthSnapshot: () => healthyBook({ localCausality: causal('process-b', 1) }) };
    const mixed = await buildMicroBurstContext('ETHUSDT', deps, {
      snapshotAtMs: SNAPSHOT_AT_MS,
      localNowAtMs: SNAPSHOT_AT_MS,
      timingClock: { localNow: () => SNAPSHOT_AT_MS, monotonicNow: () => 100 },
    });
    expect(mixed.dataQuality.contextValid).toBe(false);
    expect(mixed.dataQuality.invalidReasons).toContain('local_causal_process_generation_mismatch');
  });

  it('uses an immutable closed-candle decision price with explicit provenance', async () => {
    const context = await buildMicroBurstContext('ETHUSDT', depsWith(freshCandleSets()), {
      snapshotAtMs: SNAPSHOT_AT_MS,
    });
    expect(context.decisionPrice).toEqual({
      price: context.currentPrice,
      source: 'CANDLE',
      observedAtMs: SNAPSHOT_AT_MS,
    });
    expect(Object.isFrozen(context.decisionPrice)).toBe(true);
  });

  it('fails the whole context when only the 5m timeframe is stale', async () => {
    const candleSets = freshCandleSets();
    candleSets['5m'] = candlesEndingAt(20, 300_000, SNAPSHOT_AT_MS - 700_000);
    const context = await buildMicroBurstContext('ETHUSDT', depsWith(candleSets), {
      snapshotAtMs: SNAPSHOT_AT_MS,
    });
    expect(context.dataQuality.freshness1mMs).toBe(0);
    expect(context.dataQuality.freshness3mMs).toBe(0);
    expect(context.candles.candles5m).toEqual([]);
    expect(context.dataQuality.invalidReasons).toContain('5m_last_candle_stale');
    expect(context.dataQuality.contextValid).toBe(false);
    expect(context.dataQuality.invalidReasons).toContain('stale_5m_candles');
  });

  it('fails closed when BTC is unavailable or stale', async () => {
    const unavailable = await buildMicroBurstContext(
      'ETHUSDT',
      depsWith(freshCandleSets(), healthyBook(), null),
      { snapshotAtMs: SNAPSHOT_AT_MS },
    );
    expect(unavailable.dataQuality).toMatchObject({
      btcStatus: 'UNAVAILABLE',
      contextValid: false,
    });

    const stale = await buildMicroBurstContext(
      'ETHUSDT',
      depsWith(
        freshCandleSets(),
        healthyBook(),
        healthyBtc({ receivedAtMs: SNAPSHOT_AT_MS - 60_001 }),
      ),
      { snapshotAtMs: SNAPSHOT_AT_MS },
    );
    expect(stale.dataQuality).toMatchObject({ btcStatus: 'STALE', contextValid: false });
  });

  it('uses local receive time for transport freshness, not exchange observation time', async () => {
    const context = await buildMicroBurstContext(
      'ETHUSDT',
      depsWith(
        freshCandleSets(),
        healthyBook({ observedAtMs: SNAPSHOT_AT_MS - 500_000 }),
        healthyBtc({
          observedAtMs: SNAPSHOT_AT_MS - 500_000,
          receivedAtMs: SNAPSHOT_AT_MS - 1_000,
        }),
      ),
      { snapshotAtMs: SNAPSHOT_AT_MS, localNowAtMs: SNAPSHOT_AT_MS },
    );
    expect(context.dataQuality.bookAgeMs).toBe(500_000);
    expect(context.dataQuality.btcAgeMs).toBe(1_000);
    expect(context.dataQuality.btcStatus).toBe('HEALTHY');
    expect(context.dataQuality.btcFreshness).toEqual({
      receiveAgeMs: 1_000,
      receiveStatus: 'HEALTHY',
      receiveClock: 'LOCAL_WALL',
      eventAgeMs: 500_000,
      eventStatus: 'STALE',
      eventClock: 'EXCHANGE_SNAPSHOT',
      eventUncertaintyMs: null,
      microEligibleAtSnapshot: false,
    });
    expect(context.dataQuality.invalidReasons).toContain('btc_event_stale');
    expect(context.dataQuality.contextValid).toBe(false);
  });

  it('uses local time when the server snapshot trails local book receipt time', async () => {
    const localNowAtMs = SNAPSHOT_AT_MS + 1_000;
    const context = await buildMicroBurstContext(
      'ETHUSDT',
      depsWith(freshCandleSets(), healthyBook({ observedAtMs: SNAPSHOT_AT_MS + 500 })),
      { snapshotAtMs: SNAPSHOT_AT_MS, localNowAtMs },
    );
    expect(context.dataQuality.bookStatus).toBe('HEALTHY');
    expect(context.dataQuality.bookAgeMs).toBe(500);
    expect(context.dataQuality.invalidReasons).not.toContain('book_unsynced');
  });

  it('samples local time after async candles complete', async () => {
    let candlesFinished = false;
    const deps = depsWith(freshCandleSets(), healthyBook({ observedAtMs: SNAPSHOT_AT_MS + 500 }));
    deps.candles.getCandles = async (_symbol, interval) => {
      await Promise.resolve();
      candlesFinished = true;
      return freshCandleSets()[interval as keyof ReturnType<typeof freshCandleSets>];
    };
    const context = await buildMicroBurstContext('ETHUSDT', deps, {
      snapshotAtMs: SNAPSHOT_AT_MS,
      getLocalNowAtMs: () => {
        expect(candlesFinished).toBe(true);
        return SNAPSHOT_AT_MS + 1_000;
      },
    });
    expect(context.dataQuality.bookStatus).toBe('HEALTHY');
    expect(context.dataQuality.bookAgeMs).toBe(500);
    expect(context.dataQuality.invalidReasons).not.toContain('book_unsynced');
  });

  it('rejects future history rather than manufacturing a healthy replay context', async () => {
    const historical = freshCandleSets();
    const withFuture = {
      '1m': [...historical['1m'], ...candlesEndingAt(30, 60_000, SNAPSHOT_AT_MS + 30 * 60_000)],
      '3m': [...historical['3m'], ...candlesEndingAt(10, 180_000, SNAPSHOT_AT_MS + 30 * 60_000)],
      '5m': [...historical['5m'], ...candlesEndingAt(6, 300_000, SNAPSHOT_AT_MS + 30 * 60_000)],
    };
    const baseline = await buildMicroBurstContext('ETHUSDT', depsWith(historical), {
      snapshotAtMs: SNAPSHOT_AT_MS,
    });
    const replay = await buildMicroBurstContext('ETHUSDT', depsWith(withFuture), {
      snapshotAtMs: SNAPSHOT_AT_MS,
    });
    expect(baseline.dataQuality.contextValid).toBe(true);
    expect(replay.dataQuality.contextValid).toBe(false);
    expect(replay.candles).toEqual({ candles1m: [], candles3m: [], candles5m: [] });
    expect(replay.dataQuality.invalidReasons).toEqual(
      expect.arrayContaining(['1m_candle_in_future', '3m_candle_in_future', '5m_candle_in_future']),
    );
    expect(replay.candles.candles1m.every((candle) => candle.closeTime <= SNAPSHOT_AT_MS)).toBe(
      true,
    );
    expect(replay.candles.candles3m.every((candle) => candle.closeTime <= SNAPSHOT_AT_MS)).toBe(
      true,
    );
    expect(replay.candles.candles5m.every((candle) => candle.closeTime <= SNAPSHOT_AT_MS)).toBe(
      true,
    );
    expect(replay.levels.levels.every((level) => level.availableAtMs <= SNAPSHOT_AT_MS)).toBe(true);
  });

  it.each(['gap', 'volume', 'timestamp'])(
    'does not feed %s-corrupted raw candles to indicators',
    async (corruption) => {
      const sets = freshCandleSets();
      if (corruption === 'gap') sets['5m'].splice(3, 1);
      if (corruption === 'volume') sets['5m'][3].volume = -1;
      if (corruption === 'timestamp') sets['5m'][3].closeTime = NaN;
      const result = await buildMicroBurstContext('ETHUSDT', depsWith(sets), {
        snapshotAtMs: SNAPSHOT_AT_MS,
      });
      expect(result.dataQuality.contextValid).toBe(false);
      expect(result.candles.candles5m).toEqual([]);
      expect(result.levels.levels).toEqual([]);
    },
  );
});
