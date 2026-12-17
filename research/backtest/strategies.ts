/**
 * Strategy building blocks for the candle backtester: per-symbol trend signals
 * (time-series momentum, Donchian breakout, EMA crossover), long-only and ensemble
 * wrappers, buy-and-hold, and a strategy that replays a precomputed signal matrix
 * (used by the random and sign-flipped controls).
 *
 * Every signal only reads `SymbolHistory`, which ends at the bar that just closed.
 */
import type { Strategy, StrategyContext, SymbolHistory, Targets } from './engine';

/** Per-symbol signal in [−1, 1]; called once per bar, in order, with a fresh instance per run. */
export type SymbolSignal = (history: SymbolHistory) => number;

/** Applies an independent instance of a per-symbol signal to every symbol. */
export function perSymbol(name: string, factory: () => SymbolSignal): Strategy {
  return {
    name,
    create(symbols) {
      const instances = new Map(symbols.map((symbol) => [symbol, factory()]));
      return (context: StrategyContext): Targets => {
        const targets: Record<string, number> = {};
        for (const symbol of symbols) {
          const history = context.history(symbol);
          targets[symbol] = history.length === 0 ? 0 : instances.get(symbol)!(history);
        }
        return targets;
      };
    },
  };
}

/** Time-series momentum: sign of the return over the last `lookback` bars. */
export function tsmomSignal(lookback: number): SymbolSignal {
  return (history) => {
    const last = history.length - 1;
    if (last < lookback) return 0;
    const past = history.close[last - lookback];
    const now = history.close[last];
    if (!(past > 0) || !(now > 0)) return 0;
    return Math.sign(now / past - 1);
  };
}

/**
 * Donchian breakout (turtle style): enter long when the close breaks above the highest
 * high of the previous `entry` bars, short below the lowest low; exit a long when the
 * close falls below the lowest low of the previous `exit` bars (mirror for shorts).
 */
export function donchianSignal(entry: number, exit: number): SymbolSignal {
  let position = 0;
  const extreme = (values: Float64Array, from: number, to: number, max: boolean): number => {
    let result = max ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    for (let i = from; i <= to; i += 1) {
      result = max ? Math.max(result, values[i]) : Math.min(result, values[i]);
    }
    return result;
  };
  return (history) => {
    const last = history.length - 1;
    if (last < Math.max(entry, exit)) return 0;
    const close = history.close[last];
    const upper = extreme(history.high, last - entry, last - 1, true);
    const lower = extreme(history.low, last - entry, last - 1, false);
    if (position === 1 && close < extreme(history.low, last - exit, last - 1, false)) position = 0;
    if (position === -1 && close > extreme(history.high, last - exit, last - 1, true)) {
      position = 0;
    }
    if (close > upper) position = 1;
    else if (close < lower) position = -1;
    return position;
  };
}

/** EMA crossover: +1 when EMA(fast) > EMA(slow), −1 when below; 0 until `slow` bars exist. */
export function emaCrossSignal(fast: number, slow: number): SymbolSignal {
  const alphaFast = 2 / (fast + 1);
  const alphaSlow = 2 / (slow + 1);
  let processed = 0;
  let emaFast = Number.NaN;
  let emaSlow = Number.NaN;
  return (history) => {
    for (let i = processed; i < history.length; i += 1) {
      const close = history.close[i];
      if (Number.isNaN(emaFast)) {
        emaFast = close;
        emaSlow = close;
      } else {
        emaFast += alphaFast * (close - emaFast);
        emaSlow += alphaSlow * (close - emaSlow);
      }
    }
    processed = history.length;
    if (history.length < slow) return 0;
    return Math.sign(emaFast - emaSlow);
  };
}

export function longOnlySignal(signal: SymbolSignal): SymbolSignal {
  return (history) => Math.max(0, signal(history));
}

/** Average of several per-symbol signals (each keeps its own state). */
export function ensembleSignal(signals: readonly SymbolSignal[]): SymbolSignal {
  return (history) => {
    let sum = 0;
    for (const signal of signals) sum += signal(history);
    return sum / signals.length;
  };
}

/**
 * Fixed-weight buy-and-hold. With `equalWeight`, each listed symbol gets 1/N of
 * `grossWeight` where N counts the symbols listed at that bar (new listings join).
 */
export function buyAndHold(
  name: string,
  holdings: readonly string[],
  grossWeight = 1,
  equalWeight = true,
): Strategy {
  return {
    name,
    create() {
      return (context) => {
        const listed = holdings.filter((symbol) => context.history(symbol).length > 0);
        const targets: Record<string, number> = {};
        for (const symbol of listed) {
          targets[symbol] = equalWeight ? grossWeight / listed.length : grossWeight;
        }
        return targets;
      };
    },
  };
}

/** Replays precomputed targets (`matrix[symbol][t]`, NaN/0 = flat). */
export function matrixStrategy(
  name: string,
  matrix: Readonly<Record<string, Float64Array>>,
): Strategy {
  return {
    name,
    create(symbols) {
      return (context) => {
        const targets: Record<string, number> = {};
        for (const symbol of symbols) {
          const value = matrix[symbol]?.[context.index];
          targets[symbol] = Number.isFinite(value) ? value : 0;
        }
        return targets;
      };
    },
  };
}

/** Cell definition of the trend family, in bars of the panel interval. */
export type TrendRule =
  | { readonly kind: 'tsmom'; readonly lookback: number }
  | { readonly kind: 'donchian'; readonly entry: number; readonly exit: number }
  | { readonly kind: 'ema'; readonly fast: number; readonly slow: number };

export function trendSignalFactory(rule: TrendRule): () => SymbolSignal {
  switch (rule.kind) {
    case 'tsmom':
      return () => tsmomSignal(rule.lookback);
    case 'donchian':
      return () => donchianSignal(rule.entry, rule.exit);
    case 'ema':
      return () => emaCrossSignal(rule.fast, rule.slow);
  }
}

/** Builds a strategy from rules: one rule = that rule; several = their ensemble. */
export function trendStrategy(
  name: string,
  rules: readonly TrendRule[],
  longOnly: boolean,
): Strategy {
  const factories = rules.map(trendSignalFactory);
  // Long-only is applied per component, so a long-only ensemble is the fraction of rules
  // that are long (a bearish rule counts as flat, not as a vote against the others).
  return perSymbol(name, () => {
    const components = factories.map((factory) =>
      longOnly ? longOnlySignal(factory()) : factory(),
    );
    return components.length === 1 ? components[0] : ensembleSignal(components);
  });
}
