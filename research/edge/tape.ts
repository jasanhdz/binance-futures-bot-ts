/**
 * Trade tape: aggTrades of one symbol over consecutive UTC days, with a one-second index
 * (first trade per second, high/low per second) so long forward paths can be scanned in
 * O(seconds) and refined at trade level only where something happens.
 */
import { type AggTrades, loadAggTradesDay } from '../data/binance-public';

export interface Tape {
  readonly symbol: string;
  readonly timeMs: Float64Array;
  readonly price: Float64Array;
  readonly buyerMaker: Uint8Array;
  /** First second (epoch seconds) covered by the index. */
  readonly startSecond: number;
  /** secondStart[k] = index of the first trade with time >= (startSecond + k) s; length seconds+1. */
  readonly secondStart: Int32Array;
  readonly secondHigh: Float64Array;
  readonly secondLow: Float64Array;
}

export function buildTape(symbol: string, trades: AggTrades): Tape {
  const n = trades.timeMs.length;
  const startSecond = n > 0 ? Math.floor(trades.timeMs[0] / 1000) : 0;
  const endSecond = n > 0 ? Math.floor(trades.timeMs[n - 1] / 1000) + 1 : 0;
  const seconds = Math.max(0, endSecond - startSecond);
  const secondStart = new Int32Array(seconds + 1);
  const secondHigh = new Float64Array(seconds).fill(Number.NaN);
  const secondLow = new Float64Array(seconds).fill(Number.NaN);
  let index = 0;
  for (let k = 0; k < seconds; k += 1) {
    const boundary = (startSecond + k) * 1000;
    while (index < n && trades.timeMs[index] < boundary) index += 1;
    secondStart[k] = index;
  }
  secondStart[seconds] = n;
  for (let i = 0; i < n; i += 1) {
    const k = Math.floor(trades.timeMs[i] / 1000) - startSecond;
    const p = trades.price[i];
    if (!(secondHigh[k] >= p)) secondHigh[k] = p;
    if (!(secondLow[k] <= p)) secondLow[k] = p;
  }
  return {
    symbol,
    timeMs: trades.timeMs,
    price: trades.price,
    buyerMaker: trades.buyerMaker,
    startSecond,
    secondStart,
    secondHigh,
    secondLow,
  };
}

export function concatTrades(parts: readonly AggTrades[]): AggTrades {
  const n = parts.reduce((sum, part) => sum + part.timeMs.length, 0);
  const timeMs = new Float64Array(n);
  const price = new Float64Array(n);
  const quantity = new Float32Array(n);
  const buyerMaker = new Uint8Array(n);
  let offset = 0;
  for (const part of parts) {
    timeMs.set(part.timeMs, offset);
    price.set(part.price, offset);
    quantity.set(part.quantity, offset);
    buyerMaker.set(part.buyerMaker, offset);
    offset += part.timeMs.length;
  }
  return { timeMs, price, quantity, buyerMaker };
}

/** Index of the first trade with time >= t (tape length if none). */
export function indexAtOrAfter(tape: Tape, timeMs: number): number {
  let low = 0;
  let high = tape.timeMs.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (tape.timeMs[mid] < timeMs) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Index of the last trade with time <= t (-1 if none). */
export function indexAtOrBefore(tape: Tape, timeMs: number): number {
  return indexAtOrAfter(tape, timeMs + 1) - 1;
}

/**
 * First trade at or after `from` whose aggressor matches: a marketable BUY executes at the
 * ask, which is where buyer-taker trades print (`buyerMaker = 0`); a SELL at the bid.
 * Returns -1 if none before `deadlineMs`.
 */
export function aggressorFillIndex(
  tape: Tape,
  from: number,
  buy: boolean,
  deadlineMs: number,
): number {
  const wanted = buy ? 0 : 1;
  for (let i = from; i < tape.timeMs.length && tape.timeMs[i] <= deadlineMs; i += 1) {
    if (tape.buyerMaker[i] === wanted) return i;
  }
  return -1;
}

function secondOf(tape: Tape, index: number): number {
  return Math.floor(tape.timeMs[index] / 1000) - tape.startSecond;
}

/**
 * First trade index in [from, end) with price >= upper or <= lower (-1 if none). Whole
 * seconds whose high/low stay inside the band are skipped via the second index.
 */
export function firstCrossIndex(
  tape: Tape,
  from: number,
  end: number,
  upper: number,
  lower: number,
): number {
  end = Math.min(end, tape.timeMs.length);
  let i = from;
  while (i < end) {
    const k = secondOf(tape, i);
    const secondEnd = Math.min(end, tape.secondStart[k + 1]);
    const fullSecond = i === tape.secondStart[k] && secondEnd === tape.secondStart[k + 1];
    if (fullSecond && tape.secondHigh[k] < upper && tape.secondLow[k] > lower) {
      i = secondEnd;
      continue;
    }
    for (; i < secondEnd; i += 1) {
      const p = tape.price[i];
      if (p >= upper || p <= lower) return i;
    }
  }
  return -1;
}

/** Highest and lowest trade price in [from, end). */
export function rangeHighLow(tape: Tape, from: number, end: number): { high: number; low: number } {
  let high = Number.NEGATIVE_INFINITY;
  let low = Number.POSITIVE_INFINITY;
  end = Math.min(end, tape.timeMs.length);
  let i = from;
  while (i < end) {
    const k = secondOf(tape, i);
    const secondEnd = Math.min(end, tape.secondStart[k + 1]);
    if (i === tape.secondStart[k] && secondEnd === tape.secondStart[k + 1]) {
      if (tape.secondHigh[k] > high) high = tape.secondHigh[k];
      if (tape.secondLow[k] < low) low = tape.secondLow[k];
      i = secondEnd;
      continue;
    }
    for (; i < secondEnd; i += 1) {
      const p = tape.price[i];
      if (p > high) high = p;
      if (p < low) low = p;
    }
  }
  return { high, low };
}

/**
 * Loads tapes for [startMs, endMs] from the public-data cache, concatenating UTC days.
 * Keeps a small LRU of parsed days, so iterate signals in time order per symbol.
 */
export class TapeLoader {
  private readonly days = new Map<string, AggTrades | null>();
  private readonly tapes = new Map<string, Tape | null>();

  constructor(
    private readonly cacheDir: string,
    private readonly maxDays = 6,
  ) {}

  private day(symbol: string, day: string): AggTrades | null {
    const key = `${symbol}/${day}`;
    if (this.days.has(key)) {
      const value = this.days.get(key) ?? null;
      this.days.delete(key);
      this.days.set(key, value);
      return value;
    }
    const value = loadAggTradesDay(this.cacheDir, symbol, day) ?? null;
    this.days.set(key, value);
    while (this.days.size > this.maxDays) {
      const oldest = this.days.keys().next().value as string;
      this.days.delete(oldest);
    }
    return value;
  }

  /** Tape covering every UTC day touched by [startMs, endMs], or undefined if a day is missing. */
  window(symbol: string, startMs: number, endMs: number): Tape | undefined {
    const first = Math.floor(startMs / 86_400_000);
    const last = Math.floor(endMs / 86_400_000);
    const key = `${symbol}/${first}/${last}`;
    if (this.tapes.has(key)) return this.tapes.get(key) ?? undefined;
    const parts: AggTrades[] = [];
    for (let d = first; d <= last; d += 1) {
      const day = new Date(d * 86_400_000).toISOString().slice(0, 10);
      const trades = this.day(symbol, day);
      if (!trades) {
        this.remember(key, null);
        return undefined;
      }
      parts.push(trades);
    }
    const tape = buildTape(symbol, parts.length === 1 ? parts[0] : concatTrades(parts));
    this.remember(key, tape);
    return tape;
  }

  hasDay(symbol: string, day: string): boolean {
    return this.day(symbol, day) !== null;
  }

  private remember(key: string, tape: Tape | null): void {
    this.tapes.set(key, tape);
    while (this.tapes.size > 3) {
      const oldest = this.tapes.keys().next().value as string;
      this.tapes.delete(oldest);
    }
  }
}
