/**
 * Generic multi-symbol candle backtester for USD-M perpetuals.
 *
 * Timeline of bar `t` (open time o_t, close time o_t + Δ):
 *   1. At the OPEN of bar t, targets decided at the close of bar t−1 are executed at
 *      open_t ± slippage (taker fee + slippage charged on the traded notional).
 *   2. Funding events with timestamp in (o_t, o_t + Δ] are paid/received on the position
 *      held during the bar (long pays a positive rate, short receives it), priced at
 *      close_t.
 *   3. The portfolio is marked to market at close_t.
 *   4. The strategy is called with history up to and including bar t (no later bar is
 *      reachable through `StrategyContext`) and returns targets for bar t+1. Funding
 *      events are visible to the strategy once published: the rate of the interval
 *      ending at T is known at T, so at the close of bar t it sees events with
 *      timestamp ≤ close_t (never a later one).
 *
 * Accounting is linear (USD-M): equity = cash + Σ q·price, so PnL = Σ q·Δprice − costs.
 * Margin, liquidation and maintenance requirements are not modelled; the gross leverage
 * cap (default 2×, hard limit 3×) keeps the simulation in a range where they do not bind.
 */
import type { FundingEvent } from '../lib/costs';
import type { Panel } from './bars';
import { DAY_MS } from './bars';

export const HARD_MAX_GROSS_LEVERAGE = 3;

/** Read-only history of one symbol from its first listed bar up to the current bar t. */
export interface SymbolHistory {
  readonly length: number;
  readonly openTimeMs: Float64Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
}

/** Read-only published funding events of one symbol (timestamp ≤ the current bar close). */
export interface FundingHistory {
  readonly length: number;
  readonly timeMs: Float64Array;
  readonly rate: Float64Array;
}

export interface StrategyContext {
  /** Panel index of the bar that just closed. */
  readonly index: number;
  /** Close time of that bar (ms). */
  readonly closeTimeMs: number;
  readonly symbols: readonly string[];
  /** History up to and including the current bar; later bars are not reachable. */
  history(symbol: string): SymbolHistory;
  /** Funding events published up to and including `closeTimeMs`; later ones are not reachable. */
  funding(symbol: string): FundingHistory;
}

/** Target per symbol: a signal in [−1, 1] (vol-target sizing) or a weight (fixed sizing). */
export type Targets = Readonly<Record<string, number>>;
export type StrategyStep = (context: StrategyContext) => Targets;

/**
 * A strategy is a factory so every backtest starts from a fresh state. The returned step
 * is called exactly once per bar, in order, which lets strategies keep incremental state
 * (EMAs, Donchian positions) without ever seeing the future.
 */
export interface Strategy {
  readonly name: string;
  create(symbols: readonly string[]): StrategyStep;
}

export interface CostConfig {
  /** Taker fee per side, bps of traded notional (no rebates). */
  readonly takerFeeBps: number;
  /** Adverse slippage per side, bps of traded notional. */
  readonly slippageBps: number;
  /** Extra slippage = coef × trailing per-bar volatility (bps). 0 disables it. */
  readonly slippageVolCoef: number;
  /** Multiplier on funding cash flows (1 = actual, 0 = ignore funding). */
  readonly fundingMultiplier: number;
  /** Per-symbol taker fee overrides (bps), e.g. a spot leg priced at spot fees. */
  readonly takerFeeBpsBySymbol?: Readonly<Record<string, number>>;
}

export const DEFAULT_COSTS: CostConfig = Object.freeze({
  takerFeeBps: 5,
  slippageBps: 3,
  slippageVolCoef: 0,
  fundingMultiplier: 1,
});

export interface SizingConfig {
  /**
   * `fixed`: targets are portfolio weights (notional / equity).
   * `volTarget`: targets are signals; weight_i = signal_i · targetVol / σ_i / N, then
   * (optionally) scaled so the portfolio's trailing volatility equals `targetVol`.
   */
  readonly mode: 'fixed' | 'volTarget';
  /** Annualized volatility target (0.2 = 20 %). */
  readonly targetVol: number;
  /** Trailing bars used to estimate volatility and covariance. */
  readonly volLookbackBars: number;
  /** Scale inverse-vol weights to the portfolio target using the trailing covariance. */
  readonly portfolioScaling: boolean;
  /** Cap on Σ|weight|; never above `HARD_MAX_GROSS_LEVERAGE`. */
  readonly maxGrossLeverage: number;
  /** Recompute the covariance every N bars (1 = every bar). */
  readonly covarianceEveryBars: number;
  /**
   * No-trade band: an existing same-sign position is resized only when
   * |target − current| > band · |current|. Entries, exits and flips always trade.
   */
  readonly rebalanceBand: number;
}

export const DEFAULT_SIZING: SizingConfig = Object.freeze({
  mode: 'volTarget',
  targetVol: 0.2,
  volLookbackBars: 60,
  portfolioScaling: true,
  maxGrossLeverage: 2,
  covarianceEveryBars: 1,
  rebalanceBand: 0.25,
});

export interface BacktestConfig {
  readonly panel: Panel;
  readonly funding?: Readonly<Record<string, readonly FundingEvent[]>>;
  readonly strategy: Strategy;
  readonly costs?: Partial<CostConfig>;
  readonly sizing?: Partial<SizingConfig>;
  readonly initialEquity?: number;
  /** Evaluate the strategy every N bars (default 1). Ignored when `rebalanceAt` is set. */
  readonly rebalanceEveryBars?: number;
  /**
   * Calendar schedule: the strategy is evaluated at the close of bar t only when this
   * returns true for that bar's close time (e.g. `weeklySchedule`). Between evaluations no
   * orders are sent, so positions drift with prices.
   */
  readonly rebalanceAt?: (closeTimeMs: number) => boolean;
}

/**
 * Schedule that fires once a week at the bar closing exactly at `hourUtc` of `weekday`
 * (0 = Sunday … 6 = Saturday, UTC). With daily bars and `weekday = 1, hourUtc = 0` the
 * decision is taken at the Sunday close (Monday 00:00 UTC) and filled at Monday's open.
 */
export function weeklySchedule(weekday: number, hourUtc = 0): (closeTimeMs: number) => boolean {
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    throw new Error(`weekday must be an integer in [0, 6], got ${weekday}`);
  }
  return (closeTimeMs) => {
    const date = new Date(closeTimeMs);
    return (
      date.getUTCDay() === weekday &&
      date.getUTCHours() === hourUtc &&
      date.getUTCMinutes() === 0 &&
      date.getUTCSeconds() === 0
    );
  };
}

export interface TradeRecord {
  readonly symbol: string;
  readonly side: 'LONG' | 'SHORT';
  readonly entryTimeMs: number;
  readonly exitTimeMs: number;
  readonly entryPrice: number;
  readonly exitPrice: number;
  /** Absolute notional right after entry. */
  readonly entryNotional: number;
  readonly entryEquity: number;
  readonly bars: number;
  readonly grossPnl: number;
  readonly fees: number;
  readonly slippage: number;
  /** Funding paid (positive) or received (negative). */
  readonly funding: number;
  readonly netPnl: number;
  /** Still open at the end of the data (marked at the last close, no exit cost). */
  readonly openAtEnd: boolean;
}

export interface BacktestResult {
  readonly strategy: string;
  readonly symbols: readonly string[];
  readonly intervalMs: number;
  readonly barsPerYear: number;
  readonly initialEquity: number;
  readonly closeTimeMs: Float64Array;
  /** Equity marked at each bar close. */
  readonly equity: Float64Array;
  readonly grossExposure: Float64Array;
  readonly netExposure: Float64Array;
  /** Per-bar cash-flow breakdown (USDT), aligned with `closeTimeMs`. */
  readonly barGrossPnl: Float64Array;
  readonly barFees: Float64Array;
  readonly barSlippage: Float64Array;
  readonly barFunding: Float64Array;
  readonly barTradedNotional: Float64Array;
  readonly trades: readonly TradeRecord[];
  /** Raw strategy output per symbol and bar (NaN where not evaluated). */
  readonly signals: Readonly<Record<string, Float64Array>>;
  /** Final weights applied (notional / equity at the open) per symbol and bar. */
  readonly weights: Readonly<Record<string, Float64Array>>;
}

interface OpenEpisode {
  side: 'LONG' | 'SHORT';
  entryTimeMs: number;
  entryPrice: number;
  entryNotional: number;
  entryEquity: number;
  entryIndex: number;
  grossPnl: number;
  fees: number;
  slippage: number;
  funding: number;
}

function resolveSizing(partial: Partial<SizingConfig> | undefined): SizingConfig {
  const sizing = { ...DEFAULT_SIZING, ...partial };
  if (!(sizing.maxGrossLeverage > 0) || sizing.maxGrossLeverage > HARD_MAX_GROSS_LEVERAGE) {
    throw new Error(
      `maxGrossLeverage must be in (0, ${HARD_MAX_GROSS_LEVERAGE}], got ${sizing.maxGrossLeverage}`,
    );
  }
  if (sizing.volLookbackBars < 2) throw new Error('volLookbackBars must be >= 2');
  return sizing;
}

/** Bars per year for an interval (crypto trades 365 days a year). */
export function barsPerYear(intervalMs: number): number {
  return (365 * DAY_MS) / intervalMs;
}

function roundFundingTime(timeMs: number): number {
  // Archive timestamps sometimes carry a few ms of jitter after the hour.
  return Math.round(timeMs / 60_000) * 60_000;
}

export function runBacktest(config: BacktestConfig): BacktestResult {
  const { panel } = config;
  const costs = { ...DEFAULT_COSTS, ...config.costs };
  const sizing = resolveSizing(config.sizing);
  const initialEquity = config.initialEquity ?? 100_000;
  const rebalanceEvery = Math.max(1, config.rebalanceEveryBars ?? 1);
  const symbols = panel.symbols;
  const n = panel.openTimeMs.length;
  const interval = panel.intervalMs;
  const perYear = barsPerYear(interval);
  const step = config.strategy.create(symbols);

  // Simple returns per symbol (NaN when either close is missing).
  const returns: Record<string, Float64Array> = {};
  for (const symbol of symbols) {
    const close = panel.series[symbol].close;
    const r = new Float64Array(n).fill(Number.NaN);
    for (let t = 1; t < n; t += 1) r[t] = close[t] / close[t - 1] - 1;
    returns[symbol] = r;
  }
  const funding: Record<string, FundingEvent[]> = {};
  const fundingCursor: Record<string, number> = {};
  const fundingColumns: Record<string, { timeMs: Float64Array; rate: Float64Array }> = {};
  for (const symbol of symbols) {
    funding[symbol] = [...(config.funding?.[symbol] ?? [])]
      .map((event) => ({ timeMs: roundFundingTime(event.timeMs), rate: event.rate }))
      .sort((a, b) => a.timeMs - b.timeMs);
    fundingCursor[symbol] = 0;
    fundingColumns[symbol] = {
      timeMs: Float64Array.from(funding[symbol], (event) => event.timeMs),
      rate: Float64Array.from(funding[symbol], (event) => event.rate),
    };
  }
  const feeBps = (symbol: string): number =>
    costs.takerFeeBpsBySymbol?.[symbol] ?? costs.takerFeeBps;

  const closeTimeMs = new Float64Array(n);
  const equityCurve = new Float64Array(n);
  const grossExposure = new Float64Array(n);
  const netExposure = new Float64Array(n);
  const barGrossPnl = new Float64Array(n);
  const barFees = new Float64Array(n);
  const barSlippage = new Float64Array(n);
  const barFunding = new Float64Array(n);
  const barTradedNotional = new Float64Array(n);
  const signals: Record<string, Float64Array> = {};
  const weights: Record<string, Float64Array> = {};
  for (const symbol of symbols) {
    signals[symbol] = new Float64Array(n).fill(Number.NaN);
    weights[symbol] = new Float64Array(n);
  }

  const quantity: Record<string, number> = {};
  const lastMark: Record<string, number> = {};
  const episodes: Record<string, OpenEpisode | undefined> = {};
  for (const symbol of symbols) {
    quantity[symbol] = 0;
    lastMark[symbol] = Number.NaN;
  }
  const trades: TradeRecord[] = [];
  let cash = initialEquity;
  let pending: Record<string, number> | undefined;

  // Covariance cache (annualized) over eligible symbols.
  let covarianceIndex = -Infinity;
  let cachedVol: Record<string, number> = {};
  let cachedCov: Record<string, Record<string, number>> = {};

  const estimateRisk = (t: number): void => {
    const lookback = sizing.volLookbackBars;
    const eligible = symbols.filter((symbol) => {
      const first = panel.series[symbol].firstIndex;
      return t - lookback >= first;
    });
    const means: Record<string, number> = {};
    for (const symbol of eligible) {
      const r = returns[symbol];
      let sum = 0;
      for (let k = t - lookback + 1; k <= t; k += 1) sum += r[k];
      means[symbol] = sum / lookback;
    }
    const vol: Record<string, number> = {};
    const cov: Record<string, Record<string, number>> = {};
    for (let a = 0; a < eligible.length; a += 1) {
      const sa = eligible[a];
      cov[sa] = cov[sa] ?? {};
      for (let b = a; b < eligible.length; b += 1) {
        const sb = eligible[b];
        const ra = returns[sa];
        const rb = returns[sb];
        let sum = 0;
        for (let k = t - lookback + 1; k <= t; k += 1) {
          sum += (ra[k] - means[sa]) * (rb[k] - means[sb]);
        }
        const value = (sum / (lookback - 1)) * perYear;
        cov[sa][sb] = value;
        cov[sb] = cov[sb] ?? {};
        cov[sb][sa] = value;
      }
      vol[sa] = Math.sqrt(cov[sa][sa]);
    }
    cachedVol = vol;
    cachedCov = cov;
    covarianceIndex = t;
  };

  const targetWeights = (t: number, raw: Targets): Record<string, number> => {
    const result: Record<string, number> = {};
    for (const symbol of symbols) result[symbol] = 0;
    if (sizing.mode === 'fixed') {
      for (const symbol of symbols) {
        const value = raw[symbol];
        if (Number.isFinite(value) && t >= panel.series[symbol].firstIndex) result[symbol] = value;
      }
    } else {
      if (t - covarianceIndex >= sizing.covarianceEveryBars) estimateRisk(t);
      const eligible = Object.keys(cachedVol).filter((symbol) => cachedVol[symbol] > 0);
      const count = eligible.length;
      if (count === 0) return result;
      for (const symbol of eligible) {
        const value = raw[symbol];
        if (!Number.isFinite(value) || value === 0) continue;
        const signal = Math.max(-1, Math.min(1, value));
        result[symbol] = (signal * sizing.targetVol) / cachedVol[symbol] / count;
      }
      if (sizing.portfolioScaling) {
        const active = eligible.filter((symbol) => result[symbol] !== 0);
        let variance = 0;
        for (const a of active) {
          for (const b of active) variance += result[a] * result[b] * cachedCov[a][b];
        }
        if (variance > 0) {
          const scale = sizing.targetVol / Math.sqrt(variance);
          for (const symbol of active) result[symbol] *= scale;
        }
      }
    }
    let gross = 0;
    for (const symbol of symbols) gross += Math.abs(result[symbol]);
    if (gross > sizing.maxGrossLeverage) {
      const scale = sizing.maxGrossLeverage / gross;
      for (const symbol of symbols) result[symbol] *= scale;
    }
    return result;
  };

  const historyCache = new Map<string, SymbolHistory>();
  let historyIndex = -1;
  const fundingView = (symbol: string, closeMs: number): FundingHistory => {
    const columns = fundingColumns[symbol];
    if (!columns) throw new Error(`unknown symbol ${symbol}`);
    // Number of events with timestamp ≤ closeMs (binary search).
    let lo = 0;
    let hi = columns.timeMs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (columns.timeMs[mid] <= closeMs) lo = mid + 1;
      else hi = mid;
    }
    return Object.freeze({
      length: lo,
      timeMs: columns.timeMs.subarray(0, lo),
      rate: columns.rate.subarray(0, lo),
    });
  };
  const makeContext = (t: number): StrategyContext => ({
    index: t,
    closeTimeMs: panel.openTimeMs[t] + interval,
    symbols,
    history(symbol: string): SymbolHistory {
      if (historyIndex !== t) {
        historyCache.clear();
        historyIndex = t;
      }
      const cached = historyCache.get(symbol);
      if (cached) return cached;
      const series = panel.series[symbol];
      if (!series) throw new Error(`unknown symbol ${symbol}`);
      const from = Math.min(series.firstIndex, t + 1);
      const end = t + 1;
      const view: SymbolHistory = Object.freeze({
        length: end - from,
        openTimeMs: panel.openTimeMs.subarray(from, end),
        open: series.open.subarray(from, end),
        high: series.high.subarray(from, end),
        low: series.low.subarray(from, end),
        close: series.close.subarray(from, end),
        volume: series.volume.subarray(from, end),
      });
      historyCache.set(symbol, view);
      return view;
    },
    funding(symbol: string): FundingHistory {
      return fundingView(symbol, panel.openTimeMs[t] + interval);
    },
  });

  const closeEpisode = (
    symbol: string,
    exitTimeMs: number,
    exitPrice: number,
    exitIndex: number,
    openAtEnd: boolean,
  ): void => {
    const episode = episodes[symbol];
    if (!episode) return;
    const netPnl = episode.grossPnl - episode.fees - episode.slippage - episode.funding;
    trades.push({
      symbol,
      side: episode.side,
      entryTimeMs: episode.entryTimeMs,
      exitTimeMs,
      entryPrice: episode.entryPrice,
      exitPrice,
      entryNotional: episode.entryNotional,
      entryEquity: episode.entryEquity,
      bars: exitIndex - episode.entryIndex,
      grossPnl: episode.grossPnl,
      fees: episode.fees,
      slippage: episode.slippage,
      funding: episode.funding,
      netPnl,
      openAtEnd,
    });
    episodes[symbol] = undefined;
  };

  for (let t = 0; t < n; t += 1) {
    const openTime = panel.openTimeMs[t];
    closeTimeMs[t] = openTime + interval;

    // 1. Execute pending targets at the open of bar t.
    if (pending) {
      let equityAtOpen = cash;
      for (const symbol of symbols) {
        const price = panel.series[symbol].open[t];
        const mark = Number.isFinite(price) ? price : lastMark[symbol];
        if (quantity[symbol] !== 0) equityAtOpen += quantity[symbol] * mark;
      }
      for (const symbol of symbols) {
        const price = panel.series[symbol].open[t];
        if (!Number.isFinite(price)) continue;
        const q = quantity[symbol];
        if (q !== 0) {
          const pnl = q * (price - lastMark[symbol]);
          barGrossPnl[t] += pnl;
          const episode = episodes[symbol];
          if (episode) episode.grossPnl += pnl;
        }
        lastMark[symbol] = price;
        const weight = pending[symbol] ?? 0;
        weights[symbol][t] = weight;
        const current = q * price;
        const target = weight * equityAtOpen;
        const flips = current !== 0 && target !== 0 && Math.sign(current) !== Math.sign(target);
        const enters = current === 0 && target !== 0;
        const exits = current !== 0 && target === 0;
        const resize =
          current !== 0 &&
          target !== 0 &&
          !flips &&
          Math.abs(target - current) > sizing.rebalanceBand * Math.abs(current);
        if (!(flips || enters || exits || resize)) continue;
        const delta = target / price - q;
        if (delta === 0) continue;
        const traded = Math.abs(delta) * price;
        let slipBps = costs.slippageBps;
        if (costs.slippageVolCoef > 0) {
          const vol = cachedVol[symbol];
          if (vol > 0) slipBps += (costs.slippageVolCoef * vol * 10_000) / Math.sqrt(perYear);
        }
        const fee = (traded * feeBps(symbol)) / 10_000;
        const slip = (traded * slipBps) / 10_000;
        cash -= delta * price + fee + slip;
        barFees[t] += fee;
        barSlippage[t] += slip;
        barTradedNotional[t] += traded;
        const qNew = q + delta;
        if (q !== 0 && (flips || exits)) {
          const closeShare = Math.abs(q) / Math.abs(delta);
          const episode = episodes[symbol];
          if (episode) {
            episode.fees += fee * closeShare;
            episode.slippage += slip * closeShare;
          }
          closeEpisode(symbol, openTime, price, t, false);
          if (flips) {
            episodes[symbol] = {
              side: qNew > 0 ? 'LONG' : 'SHORT',
              entryTimeMs: openTime,
              entryPrice: price,
              entryNotional: Math.abs(qNew) * price,
              entryEquity: equityAtOpen,
              entryIndex: t,
              grossPnl: 0,
              fees: fee * (1 - closeShare),
              slippage: slip * (1 - closeShare),
              funding: 0,
            };
          }
        } else if (q === 0) {
          episodes[symbol] = {
            side: qNew > 0 ? 'LONG' : 'SHORT',
            entryTimeMs: openTime,
            entryPrice: price,
            entryNotional: Math.abs(qNew) * price,
            entryEquity: equityAtOpen,
            entryIndex: t,
            grossPnl: 0,
            fees: fee,
            slippage: slip,
            funding: 0,
          };
        } else {
          const episode = episodes[symbol];
          if (episode) {
            episode.fees += fee;
            episode.slippage += slip;
          }
        }
        quantity[symbol] = exits ? 0 : qNew;
      }
      pending = undefined;
    }

    // 2. Funding during the bar, 3. mark to market at the close.
    let equity = cash;
    let gross = 0;
    let net = 0;
    for (const symbol of symbols) {
      const close = panel.series[symbol].close[t];
      const q = quantity[symbol];
      const events = funding[symbol];
      let cursor = fundingCursor[symbol];
      while (cursor < events.length && events[cursor].timeMs <= openTime) cursor += 1;
      while (cursor < events.length && events[cursor].timeMs <= openTime + interval) {
        if (q !== 0 && Number.isFinite(close)) {
          const paid = q * close * events[cursor].rate * costs.fundingMultiplier;
          cash -= paid;
          equity -= paid;
          barFunding[t] += paid;
          const episode = episodes[symbol];
          if (episode) episode.funding += paid;
        }
        cursor += 1;
      }
      fundingCursor[symbol] = cursor;
      if (q !== 0 && Number.isFinite(close)) {
        const pnl = q * (close - lastMark[symbol]);
        barGrossPnl[t] += pnl;
        const episode = episodes[symbol];
        if (episode) episode.grossPnl += pnl;
        lastMark[symbol] = close;
      }
      if (q !== 0) {
        const value = q * lastMark[symbol];
        equity += value;
        gross += Math.abs(value);
        net += value;
      }
    }
    equityCurve[t] = equity;
    grossExposure[t] = equity > 0 ? gross / equity : Number.NaN;
    netExposure[t] = equity > 0 ? net / equity : Number.NaN;

    // 4. Strategy at the close of bar t → targets for the open of bar t+1.
    const due = config.rebalanceAt ? config.rebalanceAt(closeTimeMs[t]) : t % rebalanceEvery === 0;
    if (t < n - 1 && due) {
      const raw = step(makeContext(t));
      for (const symbol of symbols) {
        const value = raw[symbol];
        signals[symbol][t] = Number.isFinite(value) ? value : 0;
      }
      pending = targetWeights(t, raw);
    }
  }

  const last = n - 1;
  for (const symbol of symbols) {
    if (episodes[symbol]) {
      closeEpisode(symbol, closeTimeMs[last], lastMark[symbol], n, true);
    }
  }
  trades.sort((a, b) => a.entryTimeMs - b.entryTimeMs || a.symbol.localeCompare(b.symbol));

  return {
    strategy: config.strategy.name,
    symbols,
    intervalMs: interval,
    barsPerYear: perYear,
    initialEquity,
    closeTimeMs,
    equity: equityCurve,
    grossExposure,
    netExposure,
    barGrossPnl,
    barFees,
    barSlippage,
    barFunding,
    barTradedNotional,
    trades,
    signals,
    weights,
  };
}
