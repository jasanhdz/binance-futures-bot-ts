/**
 * Rebalance planner of the trend-ensemble LIVE book (pure: no I/O, no clock).
 *
 * From the current signed positions and the frozen target weights × the allocated capital,
 * it decides per symbol which orders bring the book to its targets, with the same
 * no-trade band as the paper book (`rebalanceDecision`: entries, exits and flips always
 * trade; an existing same-sign position is resized only outside the band) and the venue's
 * filters:
 *
 * - quantities are rounded DOWN to the MARKET step through `exchange/format.ts`;
 * - decreasing or closing legs are reduce-only (a reduce-only order is exempt from
 *   MIN_NOTIONAL on Binance, -4164 "unless you choose reduce only"); a flip is a reduce-only
 *   close of the whole position plus a separate opening leg;
 * - opening/increasing legs below `minQty` or `minNotional` are skipped (never padded up);
 * - legs are sliced so each order is ≤ `maxQty` and ≤ `maxOrderNotionalUsdt` (openings keep
 *   every slice ≥ `minNotional`);
 * - target weights are clipped to ±`maxSymbolWeight` and the book to the frozen gross cap
 *   (sanity limits: the frozen sizing already respects the cap; any clip is reported).
 *
 * Prices are the reference used to convert weights to quantities (mid or mark); fills will
 * differ, which the next day's band absorbs exactly like in the paper book.
 */
import { formatQuantity, stepDecimals } from '../../../exchange/format';
import { rebalanceDecision } from './TrendSizing';

export interface PlannerSymbolRules {
  /** MARKET step as the exchange string (e.g. "0.001"). */
  readonly stepSize: string;
  readonly minQty: number;
  /** Max quantity of one order (MARKET_LOT_SIZE.maxQty). */
  readonly maxQty: number;
  readonly minNotional: number;
}

export interface PlannerSymbolInput {
  readonly symbol: string;
  readonly targetWeight: number;
  /** Signed current position (LONG > 0). */
  readonly currentQuantity: number;
  /** Reference price (> 0); a non-finite price skips the symbol. */
  readonly price: number;
  readonly rules: PlannerSymbolRules;
}

export interface RebalancePlanInput {
  readonly capitalUsdt: number;
  readonly rebalanceBand: number;
  readonly maxGrossLeverage: number;
  readonly maxSymbolWeight: number;
  readonly maxOrderNotionalUsdt: number;
  readonly symbols: readonly PlannerSymbolInput[];
  /** False when the daily loss stop blocks increases: only closes/reductions are planned. */
  readonly allowIncreases?: boolean;
}

/** CLOSE: to flat (exit or first half of a flip). REDUCE: same sign, smaller. */
export type LegKind = 'CLOSE' | 'REDUCE' | 'OPEN' | 'INCREASE';
export type OrderSide = 'BUY' | 'SELL';

export interface PlannedLeg {
  readonly kind: LegKind;
  readonly side: OrderSide;
  readonly reduceOnly: boolean;
  /** Total leg quantity (sum of the slices), on the step. */
  readonly quantity: number;
  /** Slice quantities, on the step, in sending order. */
  readonly slices: readonly number[];
  /** quantity × reference price. */
  readonly notional: number;
}

export type SymbolAction = 'HOLD' | 'ENTER' | 'EXIT' | 'RESIZE' | 'FLIP';
export type SkipReason =
  | 'FLAT'
  | 'IN_BAND'
  | 'NO_PRICE'
  | 'BELOW_MIN_QTY'
  | 'BELOW_MIN_NOTIONAL'
  | 'INCREASES_BLOCKED';

export interface SymbolPlan {
  readonly symbol: string;
  readonly action: SymbolAction;
  /** Weight after the per-symbol and gross caps. */
  readonly targetWeight: number;
  readonly targetNotional: number;
  readonly currentQuantity: number;
  readonly currentNotional: number;
  /** Signed quantity after all planned legs fill. */
  readonly plannedQuantity: number;
  readonly legs: readonly PlannedLeg[];
  /** Why (part of) the symbol does not trade; null when every due leg is planned. */
  readonly skipped: SkipReason | null;
}

export interface RebalancePlan {
  readonly symbols: readonly SymbolPlan[];
  /** Symbols whose weight was clipped to ±maxSymbolWeight. */
  readonly clippedSymbols: readonly string[];
  /** Factor applied to every weight to respect the gross cap (1 = none). */
  readonly grossScale: number;
  /** Σ|weight| after the caps. */
  readonly targetGross: number;
  /** Σ|planned quantity × price| / capital. */
  readonly plannedGross: number;
  readonly orderCount: number;
}

const EPS = 1e-9;

function onStep(quantity: number, step: string): number {
  return Number(formatQuantity(Math.abs(quantity), step));
}

function units(quantity: number, step: string): number {
  return Math.round(Math.abs(quantity) / Number(step));
}

function fromUnits(count: number, step: string): number {
  return Number((count * Number(step)).toFixed(stepDecimals(step)));
}

/**
 * Splits `quantity` (on the step) into near-equal slices of at most `maxQty` and
 * `maxNotional`; opening legs never produce a slice below `minNotional`/`minQty`.
 */
export function sliceQuantity(
  quantity: number,
  price: number,
  rules: PlannerSymbolRules,
  maxNotional: number,
  reduceOnly: boolean,
): number[] {
  const total = units(quantity, rules.stepSize);
  if (total <= 0) return [];
  const step = Number(rules.stepSize);
  const byQty = Math.max(1, Math.floor(rules.maxQty / step + EPS));
  const byNotional = Math.max(1, Math.floor(maxNotional / price / step + EPS));
  const perSlice = Math.min(byQty, byNotional);
  const hardMin = Math.ceil(total / byQty);
  let count = Math.max(1, Math.ceil(total / perSlice));
  if (!reduceOnly) {
    const minUnits = Math.max(
      Math.ceil(rules.minQty / step - EPS),
      Math.ceil(rules.minNotional / price / step - EPS),
    );
    while (count > hardMin && Math.floor(total / count) < minUnits) count -= 1;
  }
  const base = Math.floor(total / count);
  const extra = total - base * count;
  const slices: number[] = [];
  for (let i = 0; i < count; i += 1)
    slices.push(fromUnits(base + (i < extra ? 1 : 0), rules.stepSize));
  return slices;
}

function leg(
  kind: LegKind,
  side: OrderSide,
  quantity: number,
  price: number,
  rules: PlannerSymbolRules,
  maxNotional: number,
): PlannedLeg {
  const reduceOnly = kind === 'CLOSE' || kind === 'REDUCE';
  const slices = sliceQuantity(quantity, price, rules, maxNotional, reduceOnly);
  const total = fromUnits(
    slices.reduce((sum, slice) => sum + units(slice, rules.stepSize), 0),
    rules.stepSize,
  );
  return { kind, side, reduceOnly, quantity: total, slices, notional: total * price };
}

/** Why an opening quantity cannot be sent, or null when it can. */
function openingBlocked(
  quantity: number,
  price: number,
  rules: PlannerSymbolRules,
): 'BELOW_MIN_QTY' | 'BELOW_MIN_NOTIONAL' | null {
  if (quantity <= 0 || quantity + EPS < rules.minQty) return 'BELOW_MIN_QTY';
  if (quantity * price + EPS < rules.minNotional) return 'BELOW_MIN_NOTIONAL';
  return null;
}

/** Caps applied to the raw weights: per-symbol clip, then gross scale. */
export function capWeights(
  weights: Readonly<Record<string, number>>,
  maxSymbolWeight: number,
  maxGrossLeverage: number,
): { weights: Record<string, number>; clipped: string[]; grossScale: number; gross: number } {
  const out: Record<string, number> = {};
  const clipped: string[] = [];
  let gross = 0;
  for (const [symbol, raw] of Object.entries(weights)) {
    const weight = Number.isFinite(raw) ? raw : 0;
    const capped = Math.max(-maxSymbolWeight, Math.min(maxSymbolWeight, weight));
    if (capped !== weight) clipped.push(symbol);
    out[symbol] = capped;
    gross += Math.abs(capped);
  }
  let grossScale = 1;
  if (gross > maxGrossLeverage + EPS) {
    grossScale = maxGrossLeverage / gross;
    for (const symbol of Object.keys(out)) out[symbol] *= grossScale;
    gross = maxGrossLeverage;
  }
  return { weights: out, clipped, grossScale, gross };
}

export function planRebalance(input: RebalancePlanInput): RebalancePlan {
  const allowIncreases = input.allowIncreases ?? true;
  const caps = capWeights(
    Object.fromEntries(input.symbols.map((s) => [s.symbol, s.targetWeight])),
    input.maxSymbolWeight,
    input.maxGrossLeverage,
  );
  const plans: SymbolPlan[] = [];
  let plannedNotional = 0;
  let orderCount = 0;
  for (const s of input.symbols) {
    const weight = caps.weights[s.symbol] ?? 0;
    const q = s.currentQuantity;
    const base = {
      symbol: s.symbol,
      targetWeight: weight,
      targetNotional: weight * input.capitalUsdt,
      currentQuantity: q,
    };
    if (!(Number.isFinite(s.price) && s.price > 0)) {
      plans.push({
        ...base,
        action: 'HOLD',
        currentNotional: Number.NaN,
        plannedQuantity: q,
        legs: [],
        skipped: 'NO_PRICE',
      });
      continue;
    }
    const price = s.price;
    const current = q * price;
    const target = weight * input.capitalUsdt;
    // A target that rounds to zero quantity is a flat target (exit), like a zero weight.
    const targetQty = onStep(target / price, s.rules.stepSize) * Math.sign(target);
    const decision = rebalanceDecision(current, targetQty === 0 ? 0 : target, input.rebalanceBand);
    const legs: PlannedLeg[] = [];
    let skipped: SkipReason | null = null;
    let action: SymbolAction = 'HOLD';
    const closeSide: OrderSide = q > 0 ? 'SELL' : 'BUY';
    const openSide: OrderSide = target > 0 ? 'BUY' : 'SELL';
    const max = input.maxOrderNotionalUsdt;
    if (!decision.trade) {
      skipped = current !== 0 || targetQty !== 0 ? 'IN_BAND' : 'FLAT';
    } else if (decision.exits) {
      action = 'EXIT';
      legs.push(leg('CLOSE', closeSide, Math.abs(q), price, s.rules, max));
    } else if (decision.flips) {
      action = 'FLIP';
      legs.push(leg('CLOSE', closeSide, Math.abs(q), price, s.rules, max));
      const open = Math.abs(targetQty);
      const blocked = allowIncreases
        ? openingBlocked(open, price, s.rules)
        : ('INCREASES_BLOCKED' as const);
      if (blocked) skipped = blocked;
      else legs.push(leg('OPEN', openSide, open, price, s.rules, max));
    } else if (decision.enters) {
      const open = Math.abs(targetQty);
      const blocked = allowIncreases
        ? openingBlocked(open, price, s.rules)
        : ('INCREASES_BLOCKED' as const);
      if (blocked) skipped = blocked;
      else {
        action = 'ENTER';
        legs.push(leg('OPEN', openSide, open, price, s.rules, max));
      }
    } else {
      const delta = onStep(Math.abs(targetQty - q), s.rules.stepSize);
      const increases = Math.abs(targetQty) > Math.abs(q);
      if (increases) {
        const blocked = allowIncreases
          ? openingBlocked(delta, price, s.rules)
          : ('INCREASES_BLOCKED' as const);
        if (blocked) skipped = blocked;
        else {
          action = 'RESIZE';
          legs.push(leg('INCREASE', openSide, delta, price, s.rules, max));
        }
      } else if (delta <= 0 || delta + EPS < s.rules.minQty) {
        skipped = 'BELOW_MIN_QTY';
      } else {
        action = 'RESIZE';
        legs.push(leg('REDUCE', closeSide, delta, price, s.rules, max));
      }
    }
    let planned = q;
    for (const l of legs) planned += (l.side === 'BUY' ? 1 : -1) * l.quantity;
    planned = Number(planned.toFixed(stepDecimals(s.rules.stepSize)));
    plannedNotional += Math.abs(planned * price);
    orderCount += legs.reduce((sum, l) => sum + l.slices.length, 0);
    plans.push({
      ...base,
      action,
      currentNotional: current,
      plannedQuantity: planned,
      legs,
      skipped,
    });
  }
  return {
    symbols: plans,
    clippedSymbols: caps.clipped,
    grossScale: caps.grossScale,
    targetGross: caps.gross,
    plannedGross: input.capitalUsdt > 0 ? plannedNotional / input.capitalUsdt : Number.NaN,
    orderCount,
  };
}
