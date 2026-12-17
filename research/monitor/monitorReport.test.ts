import { describe, expect, it } from 'vitest';
import type { CandidateSummary, WindowSummary } from './candidates';
import { evaluateTrendCriteria, tally } from './criteria';
import {
  HISTORY_COLUMNS,
  type MonitorReport,
  historyRows,
  parseHistory,
  previousMeasurement,
  renderMarkdown,
  summaryLines,
  upsertHistory,
  withDirection,
} from './monitorReport';

function window(overrides: Partial<WindowSummary> = {}): WindowSummary {
  const criteria = evaluateTrendCriteria({
    meanLow: -0.046,
    randomPercentile: 0.995,
    maxDrawdown: 0.239,
    subsetTotalReturn: 0.546,
    costShareOfGross: 0.196,
    isSharpe: 1.38,
  });
  return {
    window: 'live',
    from: '2024-01-01',
    to: '2026-11-30',
    days: 1065,
    totalReturn: 0.755,
    cagr: 0.213,
    annualVol: 0.224,
    sharpe: 0.97,
    sharpeLow: -0.21,
    sharpeHigh: 2.16,
    meanAnnual: 0.218,
    meanLow: -0.046,
    meanHigh: 0.49,
    maxDrawdown: 0.239,
    costShare: 0.196,
    costShareDefinition: 'costes / bruto',
    randomPercentile: 0.995,
    randomMedianSharpe: -0.51,
    randomSeeds: 100,
    criteria,
    tally: tally(criteria),
    monthsToC1: 18,
    ...overrides,
  };
}

const candidate: CandidateSummary = {
  id: 'ens-1d-LS',
  family: 'tendencia',
  study: 'docs/research/reports/2026-12-trend-following-v1.md',
  isSharpe: 1.38,
  live: window(),
};

function report(asOf: string, meanLow = -0.046): MonitorReport {
  const c = { ...candidate, live: window({ meanLow }) };
  return {
    asOf,
    generatedAt: '2026-12-17T00:00:00.000Z',
    seeds: 100,
    dailyFallbackMonths: [],
    candidates: [{ ...c, direction: 'línea base' }],
    combination: { id: 'combo-50-50' },
  };
}

describe('history.csv', () => {
  it('appends months in order and replaces a re-run month (idempotent)', () => {
    let csv = upsertHistory('', historyRows(report('2026-11')));
    csv = upsertHistory(csv, historyRows(report('2026-12', -0.03)));
    const once = upsertHistory(csv, historyRows(report('2026-12', -0.02)));
    const twice = upsertHistory(once, historyRows(report('2026-12', -0.02)));
    expect(twice).toBe(once);
    const rows = parseHistory(once);
    expect(rows.map((r) => r.as_of)).toEqual(['2026-11', '2026-12']);
    expect(rows[1].live_mean_low).toBe('-0.02');
    expect(once.split('\n')[0]).toBe(HISTORY_COLUMNS.join(','));
  });

  it('keeps rows written with an older column set', () => {
    const legacy = 'as_of,candidate,live_sharpe\n2026-10,ens-1d-LS,0.9\n';
    const rows = parseHistory(upsertHistory(legacy, historyRows(report('2026-11'))));
    expect(rows[0]).toMatchObject({ as_of: '2026-10', live_sharpe: '0.9', direction: '' });
  });

  it('compares against the latest earlier month only', () => {
    const csv = upsertHistory(
      upsertHistory('', historyRows(report('2026-11', -0.046))),
      historyRows(report('2027-01', -0.01)),
    );
    const history = parseHistory(csv);
    expect(previousMeasurement(history, 'ens-1d-LS', '2026-12')).toEqual({
      passed: 5,
      meanLow: -0.046,
    });
    expect(previousMeasurement(history, 'ens-1d-LS', '2026-11')).toBeUndefined();
    expect(withDirection(candidate, history, '2027-02').direction).toBe('se aleja');
  });
});

describe('report text', () => {
  it('writes a 5-line summary and a Spanish markdown report', () => {
    const r: MonitorReport = {
      ...report('2026-11'),
      candidates: [
        { ...candidate, direction: 'línea base' },
        { ...candidate, id: 'xs-7d-r1d', family: 'carry de funding', direction: 'línea base' },
      ],
    };
    const lines = summaryLines(r);
    expect(lines).toHaveLength(5);
    expect(lines[1]).toContain('ens-1d-LS: línea base');
    expect(lines[1]).toContain('falla C1');
    expect(lines[4]).toContain('no hay que hacer nada');
    const md = renderMarkdown(r);
    expect(md).toContain('# Monitor de candidatas congeladas — 2026-11');
    expect(md).toContain('C1 podría cumplirse en ~18 meses');
  });

  it('flags an owner decision when a candidate passes every criterion', () => {
    const passing = window({ tally: { passed: 6, total: 6, allPass: true, failed: [] } });
    const r: MonitorReport = {
      ...report('2027-06'),
      candidates: [{ ...candidate, live: passing, direction: 'se acerca' }],
    };
    expect(summaryLines(r)[3]).toContain('requiere una decisión explícita del propietario');
  });
});
