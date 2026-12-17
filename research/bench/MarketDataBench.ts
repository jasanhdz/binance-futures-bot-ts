/**
 * Synthetic market-data replay benchmark.
 *
 * Feeds recorded-format USD-M depth diffs (`U/u/pu/b/a`, 100 ms) and aggTrades for N symbols
 * through the production market-data path (SynchronizedOrderBook, RollingAggTradeBuffer) and
 * the micro evaluation reads (context build every evaluation interval, outcome tracker trade
 * observation), on a simulated clock. Generation cost is excluded: each simulated second is
 * generated first and only its processing is timed.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SynchronizedOrderBook } from '../../src/market-data/SynchronizedOrderBook';
import { RollingAggTradeBuffer } from '../../src/market-data/RollingAggTradeBuffer';
import type {
  AggTradeEvent,
  BinanceDepthDiffEvent,
  BinanceDepthSnapshot,
} from '../../src/market-data/MarketData';
import { buildMicroBurstContext } from '../../src/strategies/micro-burst/domain/MicroBurstContextBuilder';
import { MicroBurstOutcomeTracker } from '../../src/strategies/micro-burst/telemetry/MicroBurstOutcomeTracker';
import { MicroBurstOutcomeJournal } from '../../src/strategies/micro-burst/telemetry/MicroBurstOutcomeJournal';
import { freezeSignalSnapshot } from '../../src/strategies/micro-burst/telemetry/MicroBurstOutcomeEngine';
import type { Logger } from '../../src/observability/Logger';
import type { Candle } from '../../src/shared/types';

export interface MarketDataBenchOptions {
  symbols: number;
  minutes: number;
  diffHz: number;
  tradesPerSecond: number;
  evaluationIntervalMs: number;
  signalIntervalMs: number;
  seed: number;
  /** `market_data.book_max_levels_per_side`; undefined = component default. */
  bookMaxLevelsPerSide?: number;
}

export interface MarketDataBenchResult {
  options: MarketDataBenchOptions;
  simulatedMinutes: number;
  processingCpuMs: number;
  cpuMsPerSimulatedMinute: number;
  diffsApplied: number;
  tradesApplied: number;
  evaluations: number;
  signalsTracked: number;
  heapUsedMb: number;
  maxBookLevelsPerSide: number;
  generatorBookLevelsPerSide: number;
  unhealthyBooks: number;
}

export const DEFAULT_BENCH_OPTIONS: MarketDataBenchOptions = {
  symbols: 11,
  minutes: 10,
  diffHz: 10,
  tradesPerSecond: 15,
  evaluationIntervalMs: 5_000,
  signalIntervalMs: 60_000,
  seed: 42,
};

const START_MS = 1_780_000_000_000;
const SNAPSHOT_LEVELS = 1000;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Generator-side reference of one symbol's book, in integer ticks. */
class SyntheticSymbol {
  readonly bids = new Map<number, number>();
  readonly asks = new Map<number, number>();
  mid: number;
  updateId = 1_000;
  aggId = 5_000;
  constructor(
    readonly symbol: string,
    readonly tick: number,
    startMidTicks: number,
    private readonly random: () => number,
  ) {
    this.mid = startMidTicks;
    for (let k = 1; k <= SNAPSHOT_LEVELS; k++) {
      this.bids.set(this.mid - k, this.qty());
      this.asks.set(this.mid + k, this.qty());
    }
  }

  private qty(): number {
    return Math.round((0.001 + this.random() * 20) * 1000) / 1000;
  }

  private price(ticks: number): string {
    return (ticks * this.tick).toFixed(4);
  }

  snapshot(receivedAtMs: number): BinanceDepthSnapshot {
    const bids = [...this.bids.entries()]
      .sort((a, b) => b[0] - a[0])
      .slice(0, SNAPSHOT_LEVELS)
      .map(([t, q]) => [this.price(t), String(q)] as [string, string]);
    const asks = [...this.asks.entries()]
      .sort((a, b) => a[0] - b[0])
      .slice(0, SNAPSHOT_LEVELS)
      .map(([t, q]) => [this.price(t), String(q)] as [string, string]);
    return { lastUpdateId: this.updateId, bids, asks, receivedAtMs };
  }

  /** Distance from mid with a heavy tail: most updates near the top, some far away. */
  private distance(): number {
    const u = this.random();
    if (u < 0.7) return 1 + Math.floor(this.random() * 20);
    if (u < 0.95) return 1 + Math.floor(this.random() * 400);
    return 1 + Math.floor(this.random() * 3_000);
  }

  nextDiff(atMs: number): BinanceDepthDiffEvent {
    const bids: [string, string][] = [];
    const asks: [string, string][] = [];
    const step = this.random();
    if (step < 0.2) this.mid -= 1 + Math.floor(this.random() * 3);
    else if (step > 0.8) this.mid += 1 + Math.floor(this.random() * 3);
    for (const t of [...this.bids.keys()])
      if (t >= this.mid) {
        this.bids.delete(t);
        bids.push([this.price(t), '0']);
      }
    for (const t of [...this.asks.keys()])
      if (t <= this.mid) {
        this.asks.delete(t);
        asks.push([this.price(t), '0']);
      }
    // Keep the touch populated so the book never empties at the top.
    for (const [side, book, sign] of [
      [bids, this.bids, -1],
      [asks, this.asks, 1],
    ] as const) {
      const touch = this.mid + sign;
      if (!book.has(touch)) {
        const q = this.qty();
        book.set(touch, q);
        side.push([this.price(touch), String(q)]);
      }
    }
    const changes = 10 + Math.floor(this.random() * 40);
    for (let i = 0; i < changes; i++) {
      const isBid = this.random() < 0.5;
      const t = isBid ? this.mid - this.distance() : this.mid + this.distance();
      if (Math.abs(t - this.mid) === 1) continue;
      const book = isBid ? this.bids : this.asks;
      const remove = book.has(t) && this.random() < 0.35;
      const q = remove ? 0 : this.qty();
      if (remove) book.delete(t);
      else book.set(t, q);
      (isBid ? bids : asks).push([this.price(t), remove ? '0' : String(q)]);
    }
    const U = this.updateId + 1;
    const pu = this.updateId;
    this.updateId += 1 + Math.floor(this.random() * 5);
    return { U, u: this.updateId, pu, bids, asks, E: atMs, T: atMs, receivedAtMs: atMs };
  }

  nextTrade(atMs: number): AggTradeEvent & { symbol: string } {
    this.aggId++;
    const buy = this.random() < 0.5;
    return {
      symbol: this.symbol,
      eventTime: atMs,
      receivedAtMs: atMs,
      tradeTime: atMs,
      price: (buy ? this.mid + 1 : this.mid - 1) * this.tick,
      quantity: this.qty(),
      isBuyerMaker: !buy,
      aggregateTradeId: this.aggId,
      firstTradeId: this.aggId * 3,
      lastTradeId: this.aggId * 3 + 2,
    };
  }

  candles(interval: string, limit: number, nowMs: number): Candle[] {
    const ms = interval === '1m' ? 60_000 : interval === '3m' ? 180_000 : 300_000;
    const lastClose = Math.floor(nowMs / ms) * ms - 1;
    const close = this.mid * this.tick;
    return Array.from({ length: limit }, (_, i) => {
      const closeTime = lastClose - (limit - 1 - i) * ms;
      const drift = Math.sin(i / 3) * 5 * this.tick;
      return {
        openTime: closeTime - ms + 1,
        timestamp: closeTime - ms + 1,
        open: close + drift,
        high: close + drift + 3 * this.tick,
        low: close + drift - 3 * this.tick,
        close: close + drift + this.tick,
        volume: 100 + i,
        buyVolume: 50 + i / 2,
        closeTime,
      };
    });
  }
}

function cpuMs(): number {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}

export async function runMarketDataBench(
  input: Partial<MarketDataBenchOptions> = {},
): Promise<MarketDataBenchResult> {
  const options = { ...DEFAULT_BENCH_OPTIONS, ...input };
  const random = mulberry32(options.seed);
  let now = START_MS;
  const clock = { now: () => now };
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-data-bench-'));
  const tracker = new MicroBurstOutcomeTracker({
    logger: silentLogger,
    clock,
    journal: new MicroBurstOutcomeJournal(journalDir),
  });

  const symbols = Array.from({ length: options.symbols }, (_, index) => {
    const synthetic = new SyntheticSymbol(`SYM${index}USDT`, 0.01, 100_000 + index * 1_000, random);
    let onDiff: ((event: BinanceDepthDiffEvent) => void) | null = null;
    const book = new SynchronizedOrderBook(synthetic.symbol, {
      snapshotSource: { getSnapshot: async () => synthetic.snapshot(now) },
      diffSource: {
        onDiff: (_symbol, callback) => {
          onDiff = callback;
          return () => {
            onDiff = null;
          };
        },
      },
      logger: silentLogger,
      clock,
      ...(options.bookMaxLevelsPerSide !== undefined
        ? { maxLevelsPerSide: options.bookMaxLevelsPerSide }
        : {}),
    });
    const trades = new RollingAggTradeBuffer(clock);
    return { synthetic, book, trades, diff: (event: BinanceDepthDiffEvent) => onDiff?.(event) };
  });
  for (const entry of symbols) entry.book.start();
  await new Promise((resolve) => setImmediate(resolve));

  const contextDeps = (entry: (typeof symbols)[number]) => ({
    candles: {
      getCandles: async (_symbol: string, interval: string, limit: number) =>
        entry.synthetic.candles(interval, limit, now),
    },
    book: { getDepthSnapshot: () => entry.book.getSnapshot() },
    aggTradeFlow: { getTakerFlow: () => entry.trades.getTakerFlow() },
  });

  let processingCpuMs = 0;
  let diffsApplied = 0;
  let tradesApplied = 0;
  let evaluations = 0;
  let signalsTracked = 0;
  const totalSeconds = Math.round(options.minutes * 60);
  const diffStepMs = Math.round(1000 / options.diffHz);
  for (let second = 0; second < totalSeconds; second++) {
    // Generate one simulated second (excluded from timing).
    const batch: Array<{ atMs: number; run: () => void | Promise<void> }> = [];
    const base = START_MS + second * 1000;
    for (const entry of symbols) {
      for (let t = diffStepMs; t <= 1000; t += diffStepMs) {
        const event = entry.synthetic.nextDiff(base + t);
        batch.push({
          atMs: base + t,
          run: () => {
            entry.diff(event);
            diffsApplied++;
          },
        });
        // SharedLiquidityState reads every symbol's snapshot on a 100 ms timer.
        batch.push({
          atMs: base + t,
          run: () => {
            if (entry.book.getHealth() === 'HEALTHY') entry.book.getSnapshot();
          },
        });
      }
      const trades = Math.round(options.tradesPerSecond * (0.5 + random()));
      for (let i = 0; i < trades; i++) {
        const atMs = base + 1 + Math.floor((i * 999) / Math.max(1, trades));
        const trade = entry.synthetic.nextTrade(atMs);
        batch.push({
          atMs,
          run: () => {
            entry.trades.push(trade);
            tracker.observeTradeEvent(trade);
            tradesApplied++;
          },
        });
      }
    }
    for (const [index, entry] of symbols.entries()) {
      const offset = (index * 397) % options.evaluationIntervalMs;
      const atMs = base + 1000;
      if (((second + 1) * 1000 + offset) % options.evaluationIntervalMs < 1000) {
        batch.push({
          atMs,
          run: async () => {
            await buildMicroBurstContext(entry.synthetic.symbol, contextDeps(entry), {
              snapshotAtMs: atMs,
              localNowAtMs: atMs,
            });
            evaluations++;
          },
        });
      }
      if (((second + 1) * 1000 + offset * 7) % options.signalIntervalMs < 1000) {
        const price = entry.synthetic.mid * entry.synthetic.tick;
        const signal = freezeSignalSnapshot({
          shadowSignalId: `bench-${entry.synthetic.symbol}-${atMs}`,
          strategyId: 'MICRO_BURST',
          strategyVersion: 'bench',
          codeCommitSha: 'BENCH',
          configHash: 'bench',
          symbol: entry.synthetic.symbol,
          side: random() < 0.5 ? 'LONG' : 'SHORT',
          signalAtMs: atMs,
          marketPriceAtSignal: price,
          referencePriceSource: 'MARK_PRICE',
          structuralStopPrice: price * 0.995,
          destinationPrice: price * 1.005,
          support: price * 0.997,
          resistance: price * 1.006,
          roomToTargetBps: 50,
          riskToInvalidationBps: 50,
          rewardRisk: 1,
          momentum: { direction: 'LONG', strength: 0.7, continuationScore: 0.6 },
          book: {
            status: 'HEALTHY',
            ageMs: 100,
            imbalance: 0.6,
            imbalanceSlope: 0.02,
            temporalAbsorption: false,
            temporalSweep: false,
          },
          tradeFlow: { buyTakerVolume: 1, sellTakerVolume: 1, netTakerFlow: 0, sampleCount: 5 },
          btc: {
            status: 'HEALTHY',
            ageMs: 50,
            ret1m: 0,
            ret3m: 0,
            ret5m: 0,
            acceleration: 0,
            direction: 'LONG',
            conflict: false,
          },
          confidence: 0.8,
          leverageTier: 'HIGH_CONFIRMATION',
          leverage: 10,
          positionFraction: 0.05,
          microRegime: 'RANGING',
        });
        batch.push({
          atMs,
          run: () => {
            tracker.trackSignal(signal);
            signalsTracked++;
          },
        });
      }
    }
    batch.sort((a, b) => a.atMs - b.atMs);

    const started = cpuMs();
    for (const item of batch) {
      now = item.atMs;
      const pending = item.run();
      if (pending) await pending;
    }
    tracker.flushPending(now);
    processingCpuMs += cpuMs() - started;
  }

  const gc = (globalThis as { gc?: () => void }).gc;
  gc?.();
  const heapUsedMb = process.memoryUsage().heapUsed / (1024 * 1024);
  let maxBookLevelsPerSide = 0;
  let generatorBookLevelsPerSide = 0;
  let unhealthyBooks = 0;
  for (const entry of symbols) {
    const sizes = entry.book.getLevelCounts?.() ?? { bids: 0, asks: 0 };
    maxBookLevelsPerSide = Math.max(maxBookLevelsPerSide, sizes.bids, sizes.asks);
    generatorBookLevelsPerSide = Math.max(
      generatorBookLevelsPerSide,
      entry.synthetic.bids.size,
      entry.synthetic.asks.size,
    );
    if (entry.book.getHealth() !== 'HEALTHY') unhealthyBooks++;
    entry.book.stop();
  }
  fs.rmSync(journalDir, { recursive: true, force: true });
  const simulatedMinutes = totalSeconds / 60;
  return {
    options,
    simulatedMinutes,
    processingCpuMs: Math.round(processingCpuMs),
    cpuMsPerSimulatedMinute: Math.round(processingCpuMs / simulatedMinutes),
    diffsApplied,
    tradesApplied,
    evaluations,
    signalsTracked,
    heapUsedMb: Math.round(heapUsedMb * 10) / 10,
    maxBookLevelsPerSide,
    generatorBookLevelsPerSide,
    unhealthyBooks,
  };
}
