/**
 * Paper accounting of a daily portfolio (frozen trend and funding candidates), step for step as the research
 * backtester (`research/backtest/engine.ts`) does it, with the same arithmetic order:
 *
 *   1. `executeAtOpen` — at the open of bar t, targets decided at the close of bar t−1 are
 *      filled at open_t: PnL since the last mark is realized at open_t, equity at the open
 *      sizes the targets, the no-trade band decides which symbols trade, and the traded
 *      notional pays taker fee + slippage (bps per side).
 *   2. `settleBar` — funding events with timestamp in (open_t, close_t] are paid (long pays
 *      a positive rate, short receives it) on the quantity held during the bar, priced at
 *      close_t; then the book is marked to market at close_t.
 *
 * Accounting is linear (USD-M): equity = cash + Σ q·price. Margin and liquidation are not
 * modelled (the 2× gross cap keeps the book far from them). Pure: no I/O, no clock.
 */
import type { CostConfig } from './PortfolioCosts';
import { rebalanceDecision } from './Rebalance';

export interface FundingEvent {
  readonly timeMs: number;
  /** Funding rate as a fraction (0.0001 = 1 bp); longs pay when positive. */
  readonly rate: number;
}

/** Book state. `lastMark` is null until the symbol has a price (JSON has no NaN). */
export interface PaperBookState {
  cash: number;
  quantity: Record<string, number>;
  lastMark: Record<string, number | null>;
}

export type PaperFillAction = 'ENTER' | 'EXIT' | 'FLIP' | 'RESIZE';

export interface PaperFill {
  readonly symbol: string;
  readonly action: PaperFillAction;
  readonly price: number;
  readonly targetWeight: number;
  readonly quantityBefore: number;
  readonly quantityAfter: number;
  readonly tradedNotional: number;
  readonly fee: number;
  readonly slippage: number;
}

export interface OpenExecution {
  readonly equityAtOpen: number;
  readonly fills: readonly PaperFill[];
  /** Symbols whose target stayed inside the no-trade band (no order). */
  readonly heldInBand: readonly string[];
  /** Symbols without an open price (not listed): no order, no mark. */
  readonly unpriced: readonly string[];
  readonly fees: number;
  readonly slippage: number;
  readonly tradedNotional: number;
}

export interface FundingAccrual {
  readonly symbol: string;
  readonly timeMs: number;
  readonly rate: number;
  readonly quantity: number;
  readonly price: number;
  /** Paid by the book (positive) or received (negative). */
  readonly paid: number;
}

export interface BarSettlement {
  readonly equity: number;
  readonly grossExposure: number;
  readonly netExposure: number;
  readonly funding: readonly FundingAccrual[];
  readonly fundingPaid: number;
}

export function emptyPaperBook(symbols: readonly string[], equity: number): PaperBookState {
  const quantity: Record<string, number> = {};
  const lastMark: Record<string, number | null> = {};
  for (const symbol of symbols) {
    quantity[symbol] = 0;
    lastMark[symbol] = null;
  }
  return { cash: equity, quantity, lastMark };
}

const mark = (state: PaperBookState, symbol: string): number =>
  state.lastMark[symbol] ?? Number.NaN;

/** Step 1 (mutates `state`). `openPrices[symbol]` is NaN/absent when the symbol has no price. */
export function executeAtOpen(
  state: PaperBookState,
  symbols: readonly string[],
  openPrices: Readonly<Record<string, number>>,
  weights: Readonly<Record<string, number>>,
  costs: Pick<CostConfig, 'takerFeeBps' | 'slippageBps' | 'takerFeeBpsBySymbol'>,
  rebalanceBand: number,
): OpenExecution {
  let equityAtOpen = state.cash;
  for (const symbol of symbols) {
    const price = openPrices[symbol];
    const m = Number.isFinite(price) ? price : mark(state, symbol);
    if (state.quantity[symbol] !== 0) equityAtOpen += state.quantity[symbol] * m;
  }
  const fills: PaperFill[] = [];
  const heldInBand: string[] = [];
  const unpriced: string[] = [];
  let fees = 0;
  let slippage = 0;
  let tradedNotional = 0;
  for (const symbol of symbols) {
    const price = openPrices[symbol];
    if (!Number.isFinite(price)) {
      unpriced.push(symbol);
      continue;
    }
    const q = state.quantity[symbol];
    state.lastMark[symbol] = price;
    const weight = weights[symbol] ?? 0;
    const current = q * price;
    const target = weight * equityAtOpen;
    const decision = rebalanceDecision(current, target, rebalanceBand);
    if (!decision.trade) {
      if (current !== 0 || target !== 0) heldInBand.push(symbol);
      continue;
    }
    const delta = target / price - q;
    if (delta === 0) continue;
    const traded = Math.abs(delta) * price;
    const feeBps = costs.takerFeeBpsBySymbol?.[symbol] ?? costs.takerFeeBps;
    const fee = (traded * feeBps) / 10_000;
    const slip = (traded * costs.slippageBps) / 10_000;
    state.cash -= delta * price + fee + slip;
    fees += fee;
    slippage += slip;
    tradedNotional += traded;
    const quantityAfter = decision.exits ? 0 : q + delta;
    state.quantity[symbol] = quantityAfter;
    fills.push({
      symbol,
      action: decision.flips
        ? 'FLIP'
        : decision.enters
          ? 'ENTER'
          : decision.exits
            ? 'EXIT'
            : 'RESIZE',
      price,
      targetWeight: weight,
      quantityBefore: q,
      quantityAfter,
      tradedNotional: traded,
      fee,
      slippage: slip,
    });
  }
  return { equityAtOpen, fills, heldInBand, unpriced, fees, slippage, tradedNotional };
}

/**
 * Step 2 (mutates `state`): funding of the bar, then mark to market at the close.
 * `fundingBySymbol[symbol]` must hold the events with timestamp in (open_t, close_t],
 * sorted, timestamps already rounded to the minute.
 */
export function settleBar(
  state: PaperBookState,
  symbols: readonly string[],
  closes: Readonly<Record<string, number>>,
  fundingBySymbol: Readonly<Record<string, readonly FundingEvent[]>>,
  fundingMultiplier: number,
): BarSettlement {
  let equity = state.cash;
  let gross = 0;
  let net = 0;
  let fundingPaid = 0;
  const funding: FundingAccrual[] = [];
  for (const symbol of symbols) {
    const close = closes[symbol];
    const q = state.quantity[symbol];
    for (const event of fundingBySymbol[symbol] ?? []) {
      if (q !== 0 && Number.isFinite(close)) {
        const paid = q * close * event.rate * fundingMultiplier;
        state.cash -= paid;
        equity -= paid;
        fundingPaid += paid;
        funding.push({
          symbol,
          timeMs: event.timeMs,
          rate: event.rate,
          quantity: q,
          price: close,
          paid,
        });
      }
    }
    if (q !== 0 && Number.isFinite(close)) state.lastMark[symbol] = close;
    if (q !== 0) {
      const value = q * mark(state, symbol);
      equity += value;
      gross += Math.abs(value);
      net += value;
    }
  }
  return {
    equity,
    grossExposure: equity > 0 ? gross / equity : Number.NaN,
    netExposure: equity > 0 ? net / equity : Number.NaN,
    funding,
    fundingPaid,
  };
}
