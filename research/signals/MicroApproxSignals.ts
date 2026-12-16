/**
 * `approx-v1`: an APPROXIMATION of the micro-burst entry trigger computable from public
 * 1m klines only (no order book, no exact aggTrade window). It is NOT the production
 * signal; it exists to get a larger sample with the same economic idea (reaction at a
 * pivot S/R level with momentum and taker flow in favour, target at the next level).
 *
 * Pre-declared rules (mirroring defaultMicroBurstConfig() where possible):
 * - Levels: pivots on 5m candles (3 left / 3 right), available only once the 3 right-hand
 *   candles have closed; lookback 20 five-minute candles.
 * - LONG at the close of a 1m candle when the nearest support S below the close is within
 *   50 bps, the candle low touched S (± 15 bps), the candle is green and closed above S,
 *   1m momentum is up (close > close 3 candles before) and net taker flow over the last 5
 *   candles (taker buy − taker sell volume) is positive. SHORT is the mirror image.
 * - Geometry: stop = S − 20 bps; target = nearest resistance above; room ≥ 30 bps,
 *   room/risk ≥ 1.5, and the net checks (room − 16 ≥ 30, (room − 16)/(risk + 14) ≥ 1.5).
 * - BTC conflict: skip when BTC's 3m return opposes the side by ≥ 30 bps.
 * - One signal per symbol and side every 10 minutes.
 * Not reproduced: book health/imbalance, role reversal, degrading-defence, regime and the
 * 5 s evaluation cadence.
 */
import { type Kline } from '../data/binance-public';
import { type Side } from '../lib/costs';
import { type Signal } from '../edge/signal';

export interface ApproxParams {
  readonly pivotLeft: number;
  readonly pivotRight: number;
  readonly lookback5m: number;
  readonly proximityBps: number;
  readonly touchToleranceBps: number;
  readonly stopBufferBps: number;
  readonly minRoomBps: number;
  readonly minRewardRisk: number;
  readonly roundTripCostBps: number;
  readonly coverBufferBps: number;
  readonly momentumLookback: number;
  readonly flowLookback: number;
  readonly btcConflictBps: number;
  readonly cooldownMs: number;
}

export const APPROX_V1_PARAMS: ApproxParams = Object.freeze({
  pivotLeft: 3,
  pivotRight: 3,
  lookback5m: 20,
  proximityBps: 50,
  touchToleranceBps: 15,
  stopBufferBps: 20,
  minRoomBps: 30,
  minRewardRisk: 1.5,
  roundTripCostBps: 14,
  coverBufferBps: 2,
  momentumLookback: 3,
  flowLookback: 5,
  btcConflictBps: 30,
  cooldownMs: 600_000,
});

interface Pivot {
  readonly price: number;
  readonly kind: 'HIGH' | 'LOW';
  /** Open time of the 5m pivot candle. */
  readonly barOpenMs: number;
  /** Time the pivot becomes known (close of the last right-hand candle). */
  readonly availableMs: number;
}

/** Aggregates contiguous 1m klines into 5m candles aligned to 5-minute boundaries. */
export function aggregateKlines(klines: readonly Kline[], minutes: number): Kline[] {
  const out: Kline[] = [];
  const span = minutes * 60_000;
  let current: { -readonly [K in keyof Kline]: Kline[K] } | undefined;
  let count = 0;
  for (const k of klines) {
    const bucket = Math.floor(k.openTimeMs / span) * span;
    if (!current || current.openTimeMs !== bucket) {
      if (current && count === minutes) out.push(current);
      current = { ...k, openTimeMs: bucket };
      count = 1;
      continue;
    }
    current.high = Math.max(current.high, k.high);
    current.low = Math.min(current.low, k.low);
    current.close = k.close;
    current.volume += k.volume;
    current.takerBuyVolume += k.takerBuyVolume;
    current.trades += k.trades;
    count += 1;
  }
  if (current && count === minutes) out.push(current);
  return out;
}

export function findPivots(bars: readonly Kline[], left: number, right: number): Pivot[] {
  const pivots: Pivot[] = [];
  const span = bars.length > 1 ? bars[1].openTimeMs - bars[0].openTimeMs : 300_000;
  for (let j = left; j < bars.length - right; j += 1) {
    let isHigh = true;
    let isLow = true;
    for (let o = j - left; o <= j + right; o += 1) {
      if (o === j) continue;
      if (bars[o].high >= bars[j].high) isHigh = false;
      if (bars[o].low <= bars[j].low) isLow = false;
    }
    const availableMs = bars[j + right].openTimeMs + span;
    if (isHigh)
      pivots.push({
        price: bars[j].high,
        kind: 'HIGH',
        barOpenMs: bars[j].openTimeMs,
        availableMs,
      });
    if (isLow)
      pivots.push({ price: bars[j].low, kind: 'LOW', barOpenMs: bars[j].openTimeMs, availableMs });
  }
  return pivots;
}

const bpsBetween = (from: number, to: number): number => ((to - from) * 10_000) / from;

/**
 * Generates approx-v1 signals for one symbol. `klines` must be sorted 1m candles;
 * `btcKlines` (optional) are BTCUSDT 1m candles for the conflict filter.
 */
export function generateApproxSignals(
  symbol: string,
  klines: readonly Kline[],
  btcKlines: readonly Kline[] | undefined,
  params: ApproxParams = APPROX_V1_PARAMS,
): Signal[] {
  const bars5 = aggregateKlines(klines, 5);
  const pivots = findPivots(bars5, params.pivotLeft, params.pivotRight);
  const btcCloseByOpen = new Map<number, number>();
  for (const k of btcKlines ?? []) btcCloseByOpen.set(k.openTimeMs, k.close);
  const signals: Signal[] = [];
  const lastSignal = new Map<Side, number>();
  let pivotStart = 0;
  const warmup = Math.max(params.momentumLookback, params.flowLookback);
  for (let i = warmup; i < klines.length; i += 1) {
    const candle = klines[i];
    const decisionMs = candle.openTimeMs + 60_000;
    // Contiguity: require the lookback window to have no gaps.
    if (candle.openTimeMs - klines[i - warmup].openTimeMs !== warmup * 60_000) continue;
    const windowStart = decisionMs - params.lookback5m * 300_000;
    while (pivotStart < pivots.length && pivots[pivotStart].barOpenMs < windowStart)
      pivotStart += 1;
    const available: Pivot[] = [];
    for (let p = pivotStart; p < pivots.length && pivots[p].barOpenMs < decisionMs; p += 1) {
      if (pivots[p].availableMs <= decisionMs) available.push(pivots[p]);
    }
    if (available.length === 0) continue;
    const close = candle.close;
    let flow = 0;
    for (let f = i - params.flowLookback + 1; f <= i; f += 1) {
      flow += 2 * klines[f].takerBuyVolume - klines[f].volume;
    }
    const momentum = close - klines[i - params.momentumLookback].close;
    const btcNow = btcCloseByOpen.get(candle.openTimeMs);
    const btcBefore = btcCloseByOpen.get(candle.openTimeMs - 180_000);
    const btcRet3m =
      btcNow !== undefined && btcBefore !== undefined ? bpsBetween(btcBefore, btcNow) : 0;

    for (const side of ['LONG', 'SHORT'] as const) {
      const last = lastSignal.get(side);
      if (last !== undefined && decisionMs - last < params.cooldownMs) continue;
      const long = side === 'LONG';
      if (long ? !(momentum > 0 && flow > 0) : !(momentum < 0 && flow < 0)) continue;
      if (symbol !== 'BTCUSDT' && (long ? -btcRet3m : btcRet3m) >= params.btcConflictBps) continue;
      // Defence level: nearest support below (LONG) / resistance above (SHORT).
      let level: number | undefined;
      let target: number | undefined;
      for (const pivot of available) {
        if (long) {
          if (
            pivot.kind === 'LOW' &&
            pivot.price < close &&
            (level === undefined || pivot.price > level)
          )
            level = pivot.price;
          if (
            pivot.kind === 'HIGH' &&
            pivot.price > close &&
            (target === undefined || pivot.price < target)
          )
            target = pivot.price;
        } else {
          if (
            pivot.kind === 'HIGH' &&
            pivot.price > close &&
            (level === undefined || pivot.price < level)
          )
            level = pivot.price;
          if (
            pivot.kind === 'LOW' &&
            pivot.price < close &&
            (target === undefined || pivot.price > target)
          )
            target = pivot.price;
        }
      }
      if (level === undefined || target === undefined) continue;
      if (Math.abs(bpsBetween(level, close)) > params.proximityBps) continue;
      const tolerance = (level * params.touchToleranceBps) / 10_000;
      const touched = long ? candle.low <= level + tolerance : candle.high >= level - tolerance;
      const reacted = long ? candle.close > candle.open : candle.close < candle.open;
      if (!touched || !reacted) continue;
      const stop = long
        ? level * (1 - params.stopBufferBps / 10_000)
        : level * (1 + params.stopBufferBps / 10_000);
      const room = Math.abs(bpsBetween(close, target));
      const risk = Math.abs(bpsBetween(close, stop));
      if (room < params.minRoomBps || risk <= 0 || room / risk < params.minRewardRisk) continue;
      const netRoom = room - params.coverBufferBps - params.roundTripCostBps;
      const netRisk = risk + params.roundTripCostBps;
      if (netRoom < params.minRoomBps || netRoom / netRisk < params.minRewardRisk) continue;
      lastSignal.set(side, decisionMs);
      signals.push({
        id: `approx-v1-${symbol}-${side}-${decisionMs}`,
        source: 'approx-v1',
        symbol,
        ts: decisionMs,
        side,
        entryRef: close,
        stopPrice: stop,
        targetPrice: target,
        levelPrice: level,
        tags: { roomBps: room.toFixed(1), riskBps: risk.toFixed(1) },
      });
    }
  }
  return signals;
}
