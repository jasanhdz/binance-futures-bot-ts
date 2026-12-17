import { describe, expect, it } from 'vitest';
import type { FundingSeries, PortfolioHistory } from '../../PortfolioStrategy';
import { buildPanel, type Bar } from '../../portfolio/domain/DailyBars';
import { FundingXsStrategy } from './FundingXsStrategy';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const FROM = Date.parse('2025-01-01T00:00:00Z');

function bars(days: number, listing = 0): Bar[] {
  const out: Bar[] = [];
  for (let d = listing; d < days; d += 1)
    out.push({ openTimeMs: FROM + d * DAY, open: 1, high: 1, low: 1, close: 1, volume: 1 });
  return out;
}

/** 8h funding with a constant rate per symbol from `fromDay`. */
function funding(rate: number, days: number, fromDay = 0): FundingSeries {
  const times: number[] = [];
  const rates: number[] = [];
  for (let d = fromDay; d < days; d += 1)
    for (const h of [8, 16, 24]) {
      times.push(FROM + d * DAY + h * HOUR);
      rates.push(rate);
    }
  return { length: times.length, timeMs: times, rate: rates };
}

function history(
  rates: Record<string, number>,
  days: number,
  overrides: { listing?: Record<string, number>; fundingFrom?: Record<string, number> } = {},
): PortfolioHistory {
  const symbols = Object.keys(rates);
  const panel = buildPanel(
    Object.fromEntries(symbols.map((s) => [s, bars(days, overrides.listing?.[s] ?? 0)])),
    DAY,
  );
  return {
    ...panel,
    funding: Object.fromEntries(
      symbols.map((s) => [s, funding(rates[s], days + 2, overrides.fundingFrom?.[s] ?? 0)]),
    ),
  };
}

const closeOf = (day: number) => FROM + (day + 1) * DAY;

describe('FundingXsStrategy', () => {
  it('shorts the highest trailing funding and longs the lowest (k = n/3, ±1/(2k))', () => {
    const rates = { A: 0.0003, B: 0.0001, C: -0.0002, D: 0.0002, E: 0, F: 0.00005 };
    const [targets] = new FundingXsStrategy().computeTargetSeries(
      closeOf(10),
      closeOf(10),
      history(rates, 12),
    );
    expect(targets.weights).toEqual({ A: -0.25, B: 0, C: 0.25, D: -0.25, E: 0.25, F: 0 });
    expect(targets.grossExposure).toBe(1);
    expect(targets.signals).toEqual(targets.weights);
  });

  it('stays flat with fewer than 3 eligible symbols', () => {
    const [targets] = new FundingXsStrategy().computeTargetSeries(
      closeOf(10),
      closeOf(10),
      history({ A: 0.001, B: -0.001 }, 12),
    );
    expect(targets.grossExposure).toBe(0);
  });

  it('excludes symbols not listed yet or without a covered 7-day funding window', () => {
    const rates = { A: 0.0003, B: 0.0001, C: -0.0002, D: 0.0002 };
    const h = history(rates, 12, { listing: { D: 11 }, fundingFrom: { C: 5 } });
    const [targets] = new FundingXsStrategy().computeTargetSeries(closeOf(10), closeOf(10), h);
    // Eligible: A and B only (C's window starts too late, D lists after the decision bar).
    expect(targets.grossExposure).toBe(0);
    const [later] = new FundingXsStrategy().computeTargetSeries(closeOf(11), closeOf(11), h);
    // Day 11: D is listed and C's first event (day 5, 08:00) is within 8h of the window
    // start: 4 eligible, k = 1 — short the highest (A), long the lowest (C).
    expect(later.weights).toEqual({ A: -0.5, B: 0, C: 0.5, D: 0 });
  });

  it('never reads funding published after the decision close', () => {
    const rates = { A: 0.0003, B: 0.0001, C: -0.0002 };
    const h = history(rates, 12);
    const [base] = new FundingXsStrategy().computeTargetSeries(closeOf(9), closeOf(9), h);
    expect(base.weights).toEqual({ A: -0.5, B: 0, C: 0.5 });
    const future = h.funding!.A;
    const times = Array.from(future.timeMs);
    const spiked = Array.from(future.rate, (r, i) => (times[i] > closeOf(9) ? -1 : r));
    const [again] = new FundingXsStrategy().computeTargetSeries(closeOf(9), closeOf(9), {
      ...h,
      funding: { ...h.funding, A: { length: times.length, timeMs: times, rate: spiked } },
    });
    expect(again.weights).toEqual(base.weights);
  });

  it('refuses a history without funding', () => {
    const h = history({ A: 0, B: 0, C: 0 }, 12);
    expect(() =>
      new FundingXsStrategy().computeTargets(closeOf(10), { ...h, funding: undefined }),
    ).toThrow('FUNDING_XS_HISTORY_WITHOUT_FUNDING');
  });
});
