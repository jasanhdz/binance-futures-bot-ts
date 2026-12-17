import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DAY_MS, type Bar } from '../backtest/bars';
import type { LoadedData } from '../backtest/data';
import {
  buildWeeklySummary,
  formatWeeklyMarkdown,
  formatWeeklyShort,
  isoWeekOf,
  lastCompleteWeek,
  parseIsoWeek,
  withBotFunding,
} from './weeklyShadowSummary';
import { TrendEnsembleStrategy } from '../../src/strategies/trend-ensemble/domain/TrendEnsembleStrategy';
import { TrendEnsembleShadow } from '../../src/strategies/trend-ensemble/application/TrendEnsembleShadow';
import { TrendMarketDataSource } from '../../src/strategies/trend-ensemble/application/TrendMarketDataSource';
import { TrendPaperStore } from '../../src/strategies/trend-ensemble/application/TrendPaperStore';
import { FundingXsStrategy } from '../../src/strategies/funding-xs/domain/FundingXsStrategy';
import {
  FundingXsMarketDataSource,
  FundingXsShadow,
} from '../../src/strategies/funding-xs/application/FundingXsShadow';
import { PaperPortfolioStore } from '../../src/strategies/portfolio/application/PaperPortfolioStore';
import {
  ComboStore,
  ComboTrendFundingShadow,
} from '../../src/strategies/combo-trend-funding/application/ComboTrendFundingShadow';
import { COMBO_TREND_FUNDING_V1 } from '../../src/strategies/combo-trend-funding/domain/ComboTrendFunding';
import {
  FakeTrendPort,
  hourlyFromDaily,
  silentTrendLogger,
  trendMarketFromRows,
} from '../../src/testing/trendEnsembleFixtures';

const raw = JSON.parse(
  readFileSync(
    path.join(__dirname, '../backtest/fixtures/funding-xs-parity-7sym-2024.json'),
    'utf8',
  ),
);
const market = trendMarketFromRows(raw);
const symbols: string[] = raw.symbols;
const first = market.bars.BTCUSDT[0].openTimeMs;
const START = Date.parse('2024-02-01T00:00:00Z');
const LAST = Date.parse('2024-04-28T00:00:00Z');
const DELAY = 120_000;
// The combination starts on a fixed day of the fixture instead of 2026-12-18.
const COMBO = { ...COMBO_TREND_FUNDING_V1, startDay: '2024-02-12' };
const WEEK = parseIsoWeek('2024-W15');

let dataDir: string;

/** Bot data_dir built by the real shadows driven day by day on the fixture. */
async function buildDataDir(): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), 'weekly-shadow-'));
  const port = new FakeTrendPort(market);
  const trend = new TrendEnsembleShadow({
    strategy: new TrendEnsembleStrategy(),
    source: new TrendMarketDataSource({
      pageDelayMs: 0,
      port,
      dir: path.join(dir, 'trend-ensemble', 'market'),
      symbols,
      anchorMs: first,
      logger: silentTrendLogger,
    }),
    store: new TrendPaperStore(path.join(dir, 'trend-ensemble')),
    clock: port,
    symbols,
    paperEquityUsdt: 10_000,
    rebalanceDelayMs: DELAY,
    logger: silentTrendLogger,
  });
  const funding = new FundingXsShadow({
    strategy: new FundingXsStrategy(),
    source: new FundingXsMarketDataSource({
      pageDelayMs: 0,
      port,
      dir: path.join(dir, 'funding-xs', 'market'),
      symbols,
      anchorMs: START - 10 * DAY_MS,
      logger: silentTrendLogger,
    }),
    store: new PaperPortfolioStore(path.join(dir, 'funding-xs')),
    clock: port,
    symbols,
    paperEquityUsdt: 10_000,
    rebalanceDelayMs: DELAY,
    logger: silentTrendLogger,
  });
  let nowMs = 0;
  const combo = new ComboTrendFundingShadow({
    trend: new PaperPortfolioStore(path.join(dir, 'trend-ensemble')),
    funding: new PaperPortfolioStore(path.join(dir, 'funding-xs')),
    store: new ComboStore(path.join(dir, 'combo-trend-funding')),
    paperEquityUsdt: 10_000,
    expectedDelayMs: DELAY,
    logger: silentTrendLogger,
    definition: COMBO,
    now: () => nowMs,
  });
  for (let day = START; day <= LAST; day += DAY_MS) {
    port.nowMs = day + DAY_MS + DELAY;
    nowMs = port.nowMs + 60_000;
    await trend.runDue();
    await funding.runDue();
    await combo.runDue();
  }
  return dir;
}

function loadedData(cutFundingAtMs = Infinity): LoadedData {
  const hourly: Record<string, Bar[]> = {};
  const funding: LoadedData['funding'] = Object.fromEntries(
    symbols.map((s) => [s, market.funding[s].filter((e) => e.timeMs < cutFundingAtMs)]),
  );
  for (const symbol of symbols)
    hourly[symbol] = market.bars[symbol].flatMap(hourlyFromDaily).map((k) => ({
      openTimeMs: k.openTime,
      open: k.open,
      high: k.high,
      low: k.low,
      close: k.close,
      volume: k.volume,
    }));
  return { hourly, funding, coverage: [] };
}

beforeAll(async () => {
  dataDir = await buildDataDir();
}, 120_000);
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

describe('ISO weeks', () => {
  it('numbers weeks Monday–Sunday (UTC) like ISO 8601', () => {
    expect(isoWeekOf(Date.UTC(2026, 11, 28)).id).toBe('2026-W53');
    expect(isoWeekOf(Date.UTC(2027, 0, 3)).id).toBe('2026-W53');
    expect(isoWeekOf(Date.UTC(2027, 0, 4)).id).toBe('2027-W01');
    expect(parseIsoWeek('2024-W15')).toMatchObject({ from: '2024-04-08', to: '2024-04-14' });
    expect(() => parseIsoWeek('2024-W54')).toThrow();
    // Run on Monday 2026-12-21 08:00 local → the week that ended on Sunday 2026-12-20.
    expect(lastCompleteWeek(Date.UTC(2026, 11, 21, 7)).id).toBe('2026-W51');
  });
});

describe('weekly shadow summary (fixture data_dir)', () => {
  it('summarizes the three portfolios and finds them on track with research', () => {
    const summary = buildWeeklySummary({
      dataDir,
      week: WEEK,
      data: loadedData(),
      generatedAt: 'fixture',
    });
    expect(summary.portfolios.map((p) => [p.key, p.status, p.weekDays])).toEqual([
      ['trend', 'SIGUE_AL_BACKTEST', 7],
      ['funding', 'SIGUE_AL_BACKTEST', 7],
      ['combo', 'SIGUE_AL_BACKTEST', 7],
    ]);
    const [trend, funding, combo] = summary.portfolios;
    for (const p of summary.portfolios) {
      expect(p.tracking!.divergentDays).toEqual([]);
      expect(p.tracking!.weekCompared).toBe(7);
      expect(Number.isFinite(p.weekReturn)).toBe(true);
      expect(p.maxDrawdown).toBeGreaterThanOrEqual(0);
    }
    // Funding carry is dollar-neutral at gross 1×; costs and funding are accounted.
    expect(funding.grossExposure).toBeGreaterThan(0.8);
    expect(Math.abs(funding.netExposure)).toBeLessThan(0.2);
    expect(funding.weekCosts).toBeGreaterThan(0);
    expect(funding.weekFundingPaid).not.toBe(0);
    expect(trend.startDay).toBe('2024-02-01');
    expect(combo.startDay).toBe('2024-02-12');
    const text = formatWeeklyShort(summary);
    expect(text.split('\n')).toHaveLength(4);
    expect(text).toContain('📊 Shadow semanal 2024-W15 (2024-04-08 → 2024-04-14)');
    expect(text).toContain('→ sigue al backtest');
    const md = formatWeeklyMarkdown(summary);
    expect(md).toContain('# Resumen semanal de los shadow — 2024-W15');
    expect(md).toContain('sin divergencias');
  });

  it('says "desvío — revisar" when the persisted book differs from research', () => {
    const data = loadedData();
    const tampered: LoadedData = {
      ...data,
      funding: {
        ...data.funding,
        SOLUSDT: data.funding.SOLUSDT.map((e) => ({ ...e, rate: e.rate * 3 })),
      },
    };
    const summary = buildWeeklySummary({ dataDir, week: WEEK, data: tampered, generatedAt: 'x' });
    expect(summary.portfolios.map((p) => p.statusText)).toEqual([
      'desvío — revisar',
      'desvío — revisar',
      'desvío — revisar',
    ]);
    expect(formatWeeklyMarkdown(summary)).toContain('**DIVERGENCIA**');
  });

  it('does not compare days without public funding, and completes them from the bot cache', () => {
    const cut = WEEK.fromMs - 3 * DAY_MS;
    const partial = buildWeeklySummary({
      dataDir,
      week: WEEK,
      data: loadedData(cut),
      generatedAt: 'x',
    });
    expect(partial.portfolios.map((p) => p.status)).toEqual([
      'SIN_COMPARAR',
      'SIN_COMPARAR',
      'SIN_COMPARAR',
    ]);
    expect(partial.portfolios[1].tracking!.weekUncovered).toBe(7);
    const completed = withBotFunding(loadedData(cut), dataDir);
    expect(completed.added).toBeGreaterThan(0);
    const summary = buildWeeklySummary({
      dataDir,
      week: WEEK,
      data: completed.data,
      generatedAt: 'x',
    });
    expect(summary.portfolios.map((p) => p.status)).toEqual([
      'SIGUE_AL_BACKTEST',
      'SIGUE_AL_BACKTEST',
      'SIGUE_AL_BACKTEST',
    ]);
  });

  it('works without research data and without portfolios', () => {
    const summary = buildWeeklySummary({
      dataDir,
      week: WEEK,
      trackingNote: 'Seguimiento omitido (--no-research).',
      generatedAt: 'x',
    });
    expect(summary.portfolios.every((p) => p.status === 'SIN_COMPARAR')).toBe(true);
    const empty = buildWeeklySummary({
      dataDir: path.join(dataDir, 'missing'),
      week: WEEK,
      generatedAt: 'x',
    });
    expect(empty.portfolios.every((p) => p.status === 'SIN_DATOS')).toBe(true);
    expect(formatWeeklyShort(empty)).toContain('trend (ens-1d-LS): sin datos');
  });
});
