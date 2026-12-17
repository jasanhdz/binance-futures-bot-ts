import { describe, expect, it } from 'vitest';
import { formatPortfolioDailySummary, formatSymbolWeights } from './PortfolioSummaryMessage';

describe('daily portfolio summary (reports channel)', () => {
  it('renders trend and funding with one Spanish format', () => {
    const base = {
      mode: 'shadow',
      day: '2026-12-16',
      processedDays: 1,
      equityUsdt: 10_000,
      dailyReturn: 0,
      totalReturn: 0,
      drawdown: 0,
      grossExposure: 1,
      netExposure: 0,
      fills: 8,
      costsUsdt: 8,
      fundingPaidUsdt: 0,
      weightsLine: formatSymbolWeights({ SOLUSDT: -0.13, ETHUSDT: 0.2, BTCUSDT: 0 }),
    };
    expect(formatPortfolioDailySummary({ ...base, kind: 'trend' })).toBe(
      [
        '📈 Tendencia (shadow) · 2026-12-16',
        'Capital 10.000,00 USDT · día +0,00 % · total +0,00 % · DD 0,00 %',
        'Exposición bruta 1,00× · neta +0,00× · operaciones 8 · costes 8,00 USDT · funding 0,00 USDT',
        'Pesos: SOL -13 %, ETH +20 %',
      ].join('\n'),
    );
    const funding = formatPortfolioDailySummary({
      ...base,
      kind: 'funding',
      processedDays: 3,
      equityUsdt: 9_876.5,
      dailyReturn: -0.0012,
      totalReturn: -0.0124,
      drawdown: -0.02,
      fundingPaidUsdt: -3.2,
    });
    expect(funding.split('\n')[0]).toBe('💱 Funding (shadow) · 2026-12-16 (+2 días recuperados)');
    expect(funding).toContain('Capital 9.876,50 USDT · día -0,12 % · total -1,24 % · DD 2,00 %');
    expect(funding).toContain('funding 3,20 USDT cobrado');
  });

  it('renders the combo with its reallocation line and sleeve weights', () => {
    const text = formatPortfolioDailySummary({
      kind: 'combo',
      mode: 'shadow',
      day: '2026-12-20',
      processedDays: 2,
      equityUsdt: 10_050,
      dailyReturn: 0.001,
      totalReturn: 0.005,
      drawdown: 0,
      grossExposure: 0.9,
      netExposure: 0.1,
      costsUsdt: 1.5,
      fundingPaidUsdt: 0.4,
      extraLine: 'Coste de reasignación 0,01 % · desde 2026-12-18',
      weightsLine: 'Pesos: tendencia 55 % · funding 45 %',
    });
    expect(text).toBe(
      [
        '🧩 Combo H6 (shadow) · 2026-12-20 (+1 día recuperado)',
        'Capital 10.050,00 USDT · día +0,10 % · total +0,50 % · DD 0,00 %',
        'Exposición bruta 0,90× · neta +0,10× · costes 1,50 USDT · funding 0,40 USDT pagado',
        'Coste de reasignación 0,01 % · desde 2026-12-18',
        'Pesos: tendencia 55 % · funding 45 %',
      ].join('\n'),
    );
  });

  it('says "sin posiciones" when flat', () => {
    expect(formatSymbolWeights({ BTCUSDT: 0, ETHUSDT: 0.001 })).toBe('Pesos: sin posiciones');
  });
});
