/**
 * Daily summary of a paper portfolio (trend-ensemble, funding-xs, combo H6), one format for
 * all of them (reports channel). Spanish, es-ES numbers (`src/shared/spanishFormat.ts`):
 *
 *   📈 Tendencia (shadow) · 2026-12-16
 *   Capital 10.000,00 USDT · día +0,12 % · total +1,50 % · DD 0,80 %
 *   Exposición bruta 1,00× · neta +0,20× · costes 8,00 USDT · funding 0,00 USDT
 *   Pesos: SOL -13 %, ETH +20 %
 *
 * Plain text: TelegramAdapter owns HTML escaping.
 */
import {
  esFunding,
  esNumber,
  esPct,
  esSignedPct,
  esSignedTimes,
  esTimes,
  esUsdt,
} from '../shared/spanishFormat';

export type PortfolioSummaryKind = 'trend' | 'funding' | 'combo';

export const PORTFOLIO_SUMMARY_TITLES: Readonly<
  Record<PortfolioSummaryKind, { icon: string; label: string }>
> = {
  trend: { icon: '📈', label: 'Tendencia' },
  funding: { icon: '💱', label: 'Funding' },
  combo: { icon: '🧩', label: 'Combo H6' },
};

export interface PortfolioSummaryInput {
  readonly kind: PortfolioSummaryKind;
  /** `shadow` for the paper books. */
  readonly mode: string;
  /** Last processed day (YYYY-MM-DD). */
  readonly day: string;
  /** Days processed in this run (>1 after a catch-up). */
  readonly processedDays: number;
  readonly equityUsdt: number;
  readonly dailyReturn: number;
  readonly totalReturn: number;
  /** Drawdown from the peak (≤ 0). */
  readonly drawdown: number;
  readonly grossExposure: number;
  readonly netExposure: number;
  /** Trading costs of the day (fees + slippage), USDT. */
  readonly costsUsdt: number;
  /** Funding of the day, USDT (positive = paid, negative = received). */
  readonly fundingPaidUsdt: number;
  /** Fills of the day (paper books); omitted for the combo. */
  readonly fills?: number;
  /** Last line, already formatted (`Pesos: …`). */
  readonly weightsLine: string;
  /** Optional extra line (e.g. combo reallocation cost). */
  readonly extraLine?: string;
}

export function formatPortfolioDailySummary(input: PortfolioSummaryInput): string {
  const title = PORTFOLIO_SUMMARY_TITLES[input.kind];
  const catchUp =
    input.processedDays > 1
      ? ` (+${input.processedDays - 1} ${input.processedDays === 2 ? 'día recuperado' : 'días recuperados'})`
      : '';
  return [
    `${title.icon} ${title.label} (${input.mode}) · ${input.day}${catchUp}`,
    `Capital ${esUsdt(input.equityUsdt)} · día ${esSignedPct(input.dailyReturn)} · ` +
      `total ${esSignedPct(input.totalReturn)} · DD ${esPct(Math.abs(input.drawdown))}`,
    `Exposición bruta ${esTimes(input.grossExposure)} · neta ${esSignedTimes(input.netExposure)}` +
      (input.fills === undefined ? '' : ` · operaciones ${input.fills}`) +
      ` · costes ${esUsdt(input.costsUsdt)} · funding ${esFunding(input.fundingPaidUsdt)}`,
    ...(input.extraLine ? [input.extraLine] : []),
    input.weightsLine,
  ].join('\n');
}

/** `Pesos: SOL -13 %, ETH +20 %` (non-zero target weights; `sin posiciones` when flat). */
export function formatSymbolWeights(weights: Readonly<Record<string, number>>): string {
  const parts = Object.entries(weights)
    .filter(([, weight]) => Number.isFinite(weight) && Math.round(weight * 100) !== 0)
    .map(
      ([symbol, weight]) =>
        `${symbol.replace(/USDT$/, '')} ${weight > 0 ? '+' : ''}${esNumber(weight * 100, 0)} %`,
    );
  return `Pesos: ${parts.length ? parts.join(', ') : 'sin posiciones'}`;
}
