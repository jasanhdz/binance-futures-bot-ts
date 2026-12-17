/**
 * The frozen trend candidate as a `PortfolioStrategy`: at the close of each daily bar, the
 * ensemble signal of every symbol (average of the 6 rules) is turned into vol-targeted
 * weights capped at 2× gross. Same computation as the research backtester at that bar:
 *
 * - the stateful signals are replayed from each symbol's first bar on the grid (so the
 *   grid must start at `HISTORY_ANCHOR_DAY`, like research, for identical results);
 * - risk is re-estimated at every decision bar from the trailing 60 daily returns of the
 *   symbols listed for at least 60 bars;
 * - weights = clamp(signal) · 20 % / σ / N, scaled to 20 % portfolio vol, gross ≤ 2.
 */
import type {
  PortfolioHistory,
  PortfolioStrategy,
  PortfolioTargets,
} from '../../PortfolioStrategy';
import { ENS_1D_LS, type TrendCandidate, candidateFingerprint } from './TrendEnsembleDefinition';
import { applyVolTarget, barsPerYear, capGrossLeverage, estimateRisk } from './TrendSizing';
import { type PriceHistory, type SymbolSignal, trendSymbolSignalFactory } from './TrendSignals';

export class TrendEnsembleStrategy implements PortfolioStrategy {
  readonly id = 'TREND_ENSEMBLE' as const;
  readonly definitionHash: string;
  readonly intervalMs: number;

  constructor(private readonly candidate: TrendCandidate = ENS_1D_LS) {
    if (candidate.sizing.mode !== 'volTarget') throw new Error('TREND_SIZING_MODE_UNSUPPORTED');
    this.definitionHash = candidateFingerprint(candidate);
    this.intervalMs = candidate.intervalMs;
  }

  computeTargets(asOfCloseMs: number, history: PortfolioHistory): PortfolioTargets {
    return this.computeTargetSeries(asOfCloseMs, asOfCloseMs, history)[0];
  }

  computeTargetSeries(
    fromCloseMs: number,
    toCloseMs: number,
    history: PortfolioHistory,
  ): PortfolioTargets[] {
    if (history.intervalMs !== this.intervalMs) throw new Error('TREND_HISTORY_INTERVAL_MISMATCH');
    const n = history.openTimeMs.length;
    const indexOf = (closeMs: number): number =>
      n === 0
        ? -1
        : Math.round((closeMs - this.intervalMs - history.openTimeMs[0]) / this.intervalMs);
    const from = indexOf(fromCloseMs);
    const to = indexOf(toCloseMs);
    if (from < 0 || to >= n || from > to) throw new Error('TREND_TARGET_RANGE_OUTSIDE_HISTORY');

    const { symbols, series } = history;
    const { sizing } = this.candidate;
    const perYear = barsPerYear(this.intervalMs);
    const returns: Record<string, Float64Array> = {};
    const firstIndex: Record<string, number> = {};
    for (const symbol of symbols) {
      const close = series[symbol].close;
      const r = new Float64Array(n).fill(Number.NaN);
      for (let t = 1; t < n; t += 1) r[t] = close[t] / close[t - 1] - 1;
      returns[symbol] = r;
      firstIndex[symbol] = series[symbol].firstIndex;
    }
    const factory = trendSymbolSignalFactory(this.candidate.rules, this.candidate.longOnly);
    const instances = new Map<string, SymbolSignal>(symbols.map((s) => [s, factory()]));

    const out: PortfolioTargets[] = [];
    for (let t = 0; t <= to; t += 1) {
      // Signals are stateful: every bar must be fed, in order, even before `from`.
      const raw: Record<string, number> = {};
      for (const symbol of symbols) {
        const s = series[symbol];
        const start = Math.min(s.firstIndex, t + 1);
        const view: PriceHistory = {
          length: t + 1 - start,
          high: s.high.subarray(start, t + 1),
          low: s.low.subarray(start, t + 1),
          close: s.close.subarray(start, t + 1),
        };
        raw[symbol] = view.length === 0 ? 0 : instances.get(symbol)!(view);
      }
      if (t < from) continue;
      const signals: Record<string, number> = {};
      const weights: Record<string, number> = {};
      for (const symbol of symbols) {
        signals[symbol] = Number.isFinite(raw[symbol]) ? raw[symbol] : 0;
        weights[symbol] = 0;
      }
      const risk = estimateRisk(symbols, returns, firstIndex, t, sizing.volLookbackBars, perYear);
      if (Object.keys(risk.vol).some((symbol) => risk.vol[symbol] > 0)) {
        applyVolTarget(weights, raw, risk, sizing);
      }
      capGrossLeverage(weights, symbols, sizing.maxGrossLeverage);
      let gross = 0;
      for (const symbol of symbols) gross += Math.abs(weights[symbol]);
      out.push({
        index: t,
        asOfCloseMs: history.openTimeMs[t] + this.intervalMs,
        signals,
        weights,
        grossExposure: gross,
      });
    }
    return out;
  }
}
