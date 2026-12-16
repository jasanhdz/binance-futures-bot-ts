/**
 * Post-only (maker) entry simulation on public trades.
 *
 * A buy limit at P (LONG) is considered filled only when a trade prints strictly BELOW P
 * within the resting window (`STRICT`: the queue at P must have been consumed, a
 * conservative assumption without queue data). `TOUCH` fills when a trade prints at or
 * below P (optimistic upper bound). SHORT is the mirror image.
 */
import { type Signal } from './signal';
import { type Tape, indexAtOrAfter, indexAtOrBefore } from './tape';

export type FillRule = 'STRICT' | 'TOUCH';
/** `TOUCH_PRICE`: rest at our side of the book at arrival (bid for LONG, ask for SHORT). `LEVEL`: rest at the signal's S/R level. */
export type PriceMode = 'TOUCH_PRICE' | 'LEVEL';

export interface MakerOrder {
  readonly arrivalMs: number;
  readonly limitPrice: number;
}

export interface MakerFill {
  readonly index: number;
  readonly timeMs: number;
  readonly price: number;
}

/** Best price on our side at `arrivalMs`: last seller-taker print (bid) for LONG, buyer-taker (ask) for SHORT. */
export function passivePrice(tape: Tape, signal: Signal, arrivalMs: number): number | undefined {
  const wanted = signal.side === 'LONG' ? 1 : 0;
  for (
    let i = indexAtOrBefore(tape, arrivalMs);
    i >= 0 && tape.timeMs[i] >= arrivalMs - 60_000;
    i -= 1
  ) {
    if (tape.buyerMaker[i] === wanted) return tape.price[i];
  }
  return undefined;
}

/**
 * Builds the resting order. Returns undefined when no price is available or when a LEVEL
 * order would be marketable (post-only reject: level above the ask for LONG).
 */
export function makerOrder(
  tape: Tape,
  signal: Signal,
  latencyMs: number,
  mode: PriceMode,
): MakerOrder | undefined {
  const arrivalMs = signal.ts + latencyMs;
  const touch = passivePrice(tape, signal, arrivalMs);
  if (touch === undefined) return undefined;
  if (mode === 'TOUCH_PRICE') return { arrivalMs, limitPrice: touch };
  if (signal.levelPrice === undefined) return undefined;
  const marketable = signal.side === 'LONG' ? signal.levelPrice > touch : signal.levelPrice < touch;
  if (marketable) return undefined;
  return { arrivalMs, limitPrice: signal.levelPrice };
}

export function simulateMakerFill(
  tape: Tape,
  signal: Signal,
  order: MakerOrder,
  restMs: number,
  rule: FillRule,
): MakerFill | undefined {
  const deadline = order.arrivalMs + restMs;
  const long = signal.side === 'LONG';
  for (let i = indexAtOrAfter(tape, order.arrivalMs); i < tape.timeMs.length; i += 1) {
    const t = tape.timeMs[i];
    if (t > deadline) return undefined;
    const p = tape.price[i];
    const through = long ? p < order.limitPrice : p > order.limitPrice;
    const touched = long ? p <= order.limitPrice : p >= order.limitPrice;
    if (rule === 'STRICT' ? through : touched) {
      return { index: i, timeMs: t, price: order.limitPrice };
    }
  }
  return undefined;
}
