/**
 * Forward-path evaluation of signals on a trade tape: entry after an execution latency,
 * price-path statistics (MFE/MAE per horizon) and simulated exits with costs.
 *
 * Conventions (all bps of price, signed so that positive = in favour of the position):
 * - Reference price `ref` = last trade at or before a moment (a mid proxy; no spread).
 *   `grossBps` is ref-to-ref and contains no costs at all.
 * - Taker fills use the first trade *after the latency* printed by an aggressor on our
 *   side (BUY fills at buyer-taker prints = ask, SELL at seller-taker prints = bid), so
 *   the spread is inside `netBps`; fees, extra slippage and funding come from the cost model.
 */
import {
  type CostModel,
  type FundingEvent,
  type Liquidity,
  type Side,
  grossReturnBps,
  netTradeBps,
  sideSign,
} from '../lib/costs';
import { type Signal } from './signal';
import {
  type Tape,
  aggressorFillIndex,
  firstCrossIndex,
  indexAtOrAfter,
  indexAtOrBefore,
  rangeHighLow,
} from './tape';

export interface EvalConfig {
  /** Delay between the decision and the order reaching the book (entries and exits). */
  readonly latencyMs: number;
  readonly costs: CostModel;
  /** Give up on a taker fill if no matching aggressor prints within this window. */
  readonly fillWaitMs?: number;
  readonly funding?: ReadonlyMap<string, readonly FundingEvent[]>;
}

export interface Entry {
  readonly decisionMs: number;
  /** Index/time/price of the entry fill. */
  readonly index: number;
  readonly timeMs: number;
  readonly fillPrice: number;
  /** Last trade at or before decision + latency (mid proxy). */
  readonly refPrice: number;
  readonly liquidity: Liquidity;
}

export function isBuy(side: Side, opening: boolean): boolean {
  return opening ? side === 'LONG' : side === 'SHORT';
}

/** Marketable (taker) entry at decision + latency. Undefined when the tape has no data. */
export function takerEntry(tape: Tape, signal: Signal, config: EvalConfig): Entry | undefined {
  const arrival = signal.ts + config.latencyMs;
  const refIndex = indexAtOrBefore(tape, arrival);
  const from = indexAtOrAfter(tape, arrival);
  if (refIndex < 0 || from >= tape.timeMs.length) return undefined;
  const fill = aggressorFillIndex(
    tape,
    from,
    isBuy(signal.side, true),
    arrival + (config.fillWaitMs ?? 10_000),
  );
  if (fill < 0) return undefined;
  return {
    decisionMs: signal.ts,
    index: fill,
    timeMs: tape.timeMs[fill],
    fillPrice: tape.price[fill],
    refPrice: tape.price[refIndex],
    liquidity: 'TAKER',
  };
}

export interface HorizonPoint {
  readonly horizonMs: number;
  /** Ref-to-ref return at the horizon (no costs). */
  readonly returnBps: number;
  readonly mfeBps: number;
  readonly maeBps: number;
}

/**
 * Ref-based path profile from `entry.refPrice`: return at each horizon and MFE/MAE over
 * (entry, horizon]. Undefined when the tape ends before the longest horizon.
 */
export function pathProfile(
  tape: Tape,
  side: Side,
  entry: Entry,
  horizonsMs: readonly number[],
): HorizonPoint[] | undefined {
  const sign = sideSign(side);
  const sorted = [...horizonsMs].sort((a, b) => a - b);
  const lastTime = tape.timeMs[tape.timeMs.length - 1];
  if (entry.timeMs + sorted[sorted.length - 1] > lastTime) return undefined;
  const points: HorizonPoint[] = [];
  let high = entry.refPrice;
  let low = entry.refPrice;
  let cursor = entry.index;
  for (const horizon of sorted) {
    const end = indexAtOrAfter(tape, entry.timeMs + horizon + 1);
    if (end > cursor) {
      const range = rangeHighLow(tape, cursor, end);
      if (range.high > high) high = range.high;
      if (range.low < low) low = range.low;
      cursor = end;
    }
    const last = tape.price[Math.max(entry.index, end - 1)];
    const favourable = sign > 0 ? high : low;
    const adverse = sign > 0 ? low : high;
    points.push({
      horizonMs: horizon,
      returnBps: grossReturnBps(side, entry.refPrice, last),
      mfeBps: Math.max(0, grossReturnBps(side, entry.refPrice, favourable)),
      maeBps: Math.max(0, -grossReturnBps(side, entry.refPrice, adverse)),
    });
  }
  return points;
}

export type ExitPolicy =
  | { readonly kind: 'FIXED'; readonly horizonMs: number }
  | {
      readonly kind: 'STOP_TARGET';
      readonly horizonMs: number;
      readonly stopBps: number;
      /** null = no target (exit at stop or horizon). */
      readonly targetBps: number | null;
    }
  | { readonly kind: 'MICRO_APPROX'; readonly params?: Partial<MicroExitParams> };

/**
 * Price-only approximation of the production micro-burst exit (MicroBurstExitPolicy with
 * defaultMicroBurstConfig()): structural stop, target minus cover buffer, immediate
 * adverse cut inside the proof window, profit lock after 24 bps MFE, early failure when
 * the 60 s proof window ends with MFE < 5 bps, and a 5 min max hold. The real policy also
 * needs book/flow/BTC evidence families, which public trades cannot reproduce; this
 * version treats price evidence as sufficient and never grants continuation extensions.
 */
export interface MicroExitParams {
  readonly proofWindowMs: number;
  readonly minProofExcursionBps: number;
  readonly immediateAdverseBps: number;
  readonly immediateAdverseRiskFraction: number;
  readonly immediateAdverseMaxBps: number;
  readonly maxHoldMs: number;
  readonly coverBufferBps: number;
  readonly breakEvenActivationBps: number;
  readonly protectedBps: number;
  /** Fallback stop distance when the signal has no structural stop. */
  readonly defaultStopBps: number;
}

export const DEFAULT_MICRO_EXIT_PARAMS: MicroExitParams = Object.freeze({
  proofWindowMs: 60_000,
  minProofExcursionBps: 5,
  immediateAdverseBps: 10,
  immediateAdverseRiskFraction: 0.5,
  immediateAdverseMaxBps: 18,
  maxHoldMs: 300_000,
  coverBufferBps: 2,
  breakEvenActivationBps: 24,
  // exit_estimated_round_trip_cost_bps (14) + cover buffer (2)
  protectedBps: 16,
  defaultStopBps: 30,
});

export function policyLabel(policy: ExitPolicy): string {
  switch (policy.kind) {
    case 'FIXED':
      return `FIXED_${formatDuration(policy.horizonMs)}`;
    case 'STOP_TARGET':
      return `H${formatDuration(policy.horizonMs)}_S${policy.stopBps}_T${policy.targetBps ?? 'none'}`;
    case 'MICRO_APPROX':
      return 'MICRO_APPROX';
  }
}

export function formatDuration(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

export interface TradeResult {
  readonly signalId: string;
  readonly symbol: string;
  readonly side: Side;
  readonly decisionMs: number;
  readonly policy: string;
  readonly exitReason: string;
  readonly entryTimeMs: number;
  readonly entryPrice: number;
  readonly entryLiquidity: Liquidity;
  readonly exitTimeMs: number;
  readonly exitPrice: number;
  readonly holdMs: number;
  /** Ref-to-ref, no costs. */
  readonly grossBps: number;
  /** Fill-to-fill (spread included), before fees/slippage/funding. */
  readonly fillGrossBps: number;
  readonly feesBps: number;
  readonly slippageBps: number;
  readonly fundingBps: number;
  readonly netBps: number;
  readonly mfeBps: number;
  readonly maeBps: number;
}

interface Trigger {
  readonly index: number;
  readonly reason: string;
}

function microTrigger(
  tape: Tape,
  signal: Signal,
  entry: Entry,
  params: MicroExitParams,
): Trigger | undefined {
  const sign = sideSign(signal.side);
  const base = entry.fillPrice;
  const bps = (price: number): number => (sign * (price - base) * 10_000) / base;
  const stopBps =
    signal.stopPrice !== undefined
      ? -bps(signal.stopPrice)
      : (signal.stopBps ?? params.defaultStopBps);
  const targetBps =
    signal.targetPrice !== undefined
      ? bps(signal.targetPrice) - params.coverBufferBps
      : signal.targetBps !== undefined
        ? signal.targetBps - params.coverBufferBps
        : Number.POSITIVE_INFINITY;
  const riskBps = Math.max(0, stopBps);
  const immediate = Math.max(
    params.immediateAdverseBps,
    Math.min(params.immediateAdverseMaxBps, riskBps * params.immediateAdverseRiskFraction),
  );
  const proofEnd = entry.timeMs + params.proofWindowMs;
  const holdEnd = entry.timeMs + params.maxHoldMs;
  let mfe = 0;
  let lockedStop = -stopBps;
  for (let i = entry.index; i < tape.timeMs.length; i += 1) {
    const t = tape.timeMs[i];
    if (t >= holdEnd) return { index: i, reason: 'MAX_HOLD' };
    if (t >= proofEnd && mfe < params.minProofExcursionBps) {
      return { index: i, reason: 'EARLY_FAILURE' };
    }
    const r = bps(tape.price[i]);
    if (r <= -stopBps) return { index: i, reason: 'HARD_INVALIDATION' };
    if (r >= targetBps) return { index: i, reason: 'TARGET' };
    if (t < proofEnd && r <= -immediate) return { index: i, reason: 'EARLY_FAILURE_IMMEDIATE' };
    if (lockedStop > -stopBps && r <= lockedStop) return { index: i, reason: 'PROFIT_LOCK' };
    if (r > mfe) {
      mfe = r;
      if (mfe >= params.breakEvenActivationBps)
        lockedStop = Math.max(lockedStop, params.protectedBps);
    }
  }
  return undefined;
}

function stopTargetTrigger(
  tape: Tape,
  side: Side,
  entry: Entry,
  policy: Extract<ExitPolicy, { kind: 'STOP_TARGET' }>,
): Trigger | undefined {
  const sign = sideSign(side);
  const base = entry.fillPrice;
  const stopPrice = base * (1 - (sign * policy.stopBps) / 10_000);
  const targetPrice =
    policy.targetBps === null ? undefined : base * (1 + (sign * policy.targetBps) / 10_000);
  const upper = sign > 0 ? (targetPrice ?? Number.POSITIVE_INFINITY) : stopPrice;
  const lower = sign > 0 ? stopPrice : (targetPrice ?? Number.NEGATIVE_INFINITY);
  const endIndex = indexAtOrAfter(tape, entry.timeMs + policy.horizonMs);
  if (endIndex >= tape.timeMs.length) return undefined;
  const cross = firstCrossIndex(tape, entry.index, endIndex, upper, lower);
  if (cross < 0) return { index: endIndex, reason: 'HORIZON' };
  const crossedUp = tape.price[cross] >= upper;
  const isStop = sign > 0 ? !crossedUp : crossedUp;
  return { index: cross, reason: isStop ? 'STOP' : 'TARGET' };
}

/** Simulates one exit policy from an entry. Undefined when the tape is too short. */
export function simulateExit(
  tape: Tape,
  signal: Signal,
  entry: Entry,
  policy: ExitPolicy,
  config: EvalConfig,
): TradeResult | undefined {
  let trigger: Trigger | undefined;
  if (policy.kind === 'FIXED') {
    const index = indexAtOrAfter(tape, entry.timeMs + policy.horizonMs);
    trigger = index < tape.timeMs.length ? { index, reason: 'HORIZON' } : undefined;
  } else if (policy.kind === 'STOP_TARGET') {
    trigger = stopTargetTrigger(tape, signal.side, entry, policy);
  } else {
    trigger = microTrigger(tape, signal, entry, { ...DEFAULT_MICRO_EXIT_PARAMS, ...policy.params });
  }
  if (!trigger) return undefined;
  const triggerTime = tape.timeMs[trigger.index];
  const exitArrival = triggerTime + config.latencyMs;
  const exitFrom = indexAtOrAfter(tape, exitArrival);
  if (exitFrom >= tape.timeMs.length) return undefined;
  let exitIndex = aggressorFillIndex(
    tape,
    exitFrom,
    isBuy(signal.side, false),
    exitArrival + (config.fillWaitMs ?? 10_000),
  );
  if (exitIndex < 0) exitIndex = exitFrom;
  const exitPrice = tape.price[exitIndex];
  const exitRef = tape.price[Math.max(0, indexAtOrBefore(tape, triggerTime))];
  const range = rangeHighLow(tape, entry.index, trigger.index + 1);
  const sign = sideSign(signal.side);
  const favourable = sign > 0 ? range.high : range.low;
  const adverse = sign > 0 ? range.low : range.high;
  const costs = netTradeBps(
    config.costs,
    {
      side: signal.side,
      entryPrice: entry.fillPrice,
      exitPrice,
      entryLiquidity: entry.liquidity,
      exitLiquidity: 'TAKER',
      entryMs: entry.timeMs,
      exitMs: tape.timeMs[exitIndex],
    },
    config.funding?.get(signal.symbol) ?? [],
  );
  return {
    signalId: signal.id,
    symbol: signal.symbol,
    side: signal.side,
    decisionMs: signal.ts,
    policy: policyLabel(policy),
    exitReason: trigger.reason,
    entryTimeMs: entry.timeMs,
    entryPrice: entry.fillPrice,
    entryLiquidity: entry.liquidity,
    exitTimeMs: tape.timeMs[exitIndex],
    exitPrice,
    holdMs: tape.timeMs[exitIndex] - entry.timeMs,
    grossBps: grossReturnBps(signal.side, entry.refPrice, exitRef),
    fillGrossBps: costs.grossBps,
    feesBps: costs.feesBps,
    slippageBps: costs.slippageBps,
    fundingBps: costs.fundingBps,
    netBps: costs.netBps,
    mfeBps: Math.max(0, grossReturnBps(signal.side, entry.fillPrice, favourable)),
    maeBps: Math.max(0, -grossReturnBps(signal.side, entry.fillPrice, adverse)),
  };
}
