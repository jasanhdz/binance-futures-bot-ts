/**
 * Strategy building blocks for the candle backtester: per-symbol trend signals
 * (time-series momentum, Donchian breakout, EMA crossover, long-only and ensemble wrappers;
 * defined in `src/strategies/trend-ensemble/domain/TrendSignals.ts`), buy-and-hold, and a strategy that replays a precomputed signal matrix
 * (used by the random and sign-flipped controls).
 *
 * Every signal only reads `SymbolHistory`, which ends at the bar that just closed.
 */
import type { Strategy, StrategyContext, SymbolHistory, Targets } from './engine';
import {
  type TrendRule,
  donchianSignal,
  emaCrossSignal,
  ensembleSignal,
  longOnlySignal,
  trendSignalFactory,
  trendSymbolSignalFactory,
  tsmomSignal,
} from '../../src/strategies/trend-ensemble/domain/TrendSignals';

// The trend signals of the frozen candidate live in the bot's domain (single source of
// truth); re-exported here so the studies keep their import paths.
export {
  type TrendRule,
  donchianSignal,
  emaCrossSignal,
  ensembleSignal,
  longOnlySignal,
  trendSignalFactory,
  tsmomSignal,
};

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

/** Builds a strategy from rules: one rule = that rule; several = their ensemble. */
export function trendStrategy(
  name: string,
  rules: readonly TrendRule[],
  longOnly: boolean,
): Strategy {
  // Long-only is applied per component (see `trendSymbolSignalFactory`).
  return perSymbol(name, trendSymbolSignalFactory(rules, longOnly));
}
