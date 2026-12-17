import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DAY_MS, type Bar } from '../backtest/bars';
import type { LoadedData } from '../backtest/data';
import {
  formatTrendShadowReport,
  realizedMetrics,
  selectDays,
  trackingVsResearch,
} from './trendShadowReport';
import { TrendEnsembleStrategy } from '../../src/strategies/trend-ensemble/domain/TrendEnsembleStrategy';
import { TrendEnsembleShadow } from '../../src/strategies/trend-ensemble/application/TrendEnsembleShadow';
import { TrendMarketDataSource } from '../../src/strategies/trend-ensemble/application/TrendMarketDataSource';
import { TrendPaperStore } from '../../src/strategies/trend-ensemble/application/TrendPaperStore';
import {
  FakeTrendPort,
  hourlyFromDaily,
  silentTrendLogger,
  trendMarketFromRows,
} from '../../src/testing/trendEnsembleFixtures';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const raw = JSON.parse(
  readFileSync(path.join(__dirname, '../backtest/fixtures/trend-parity-3sym-2020.json'), 'utf8'),
);
const market = trendMarketFromRows(raw);
const symbols: string[] = raw.symbols;
const first = market.bars.BTCUSDT[0].openTimeMs;
const startDay = first + 190 * DAY_MS;

async function shadowRun(days: number) {
  const dir = mkdtempSync(path.join(tmpdir(), 'trend-report-'));
  dirs.push(dir);
  const port = new FakeTrendPort(market);
  const shadow = new TrendEnsembleShadow({
    strategy: new TrendEnsembleStrategy(),
    source: new TrendMarketDataSource({
      pageDelayMs: 0,
      port,
      dir: path.join(dir, 'market'),
      symbols,
      anchorMs: first,
      logger: silentTrendLogger,
    }),
    store: new TrendPaperStore(dir),
    clock: port,
    symbols,
    paperEquityUsdt: 10_000,
    rebalanceDelayMs: 120_000,
    logger: silentTrendLogger,
  });
  for (let day = startDay; day < startDay + days * DAY_MS; day += DAY_MS) {
    port.nowMs = day + DAY_MS + 120_000;
    await shadow.runDue();
  }
  const store = new TrendPaperStore(dir);
  return { state: store.loadState()!, days: store.loadDays() };
}

/** The public-archive view of the same data (1h bars + funding), as loadData returns it. */
function loadedData(): LoadedData {
  const hourly: Record<string, Bar[]> = {};
  for (const symbol of symbols)
    hourly[symbol] = market.bars[symbol].flatMap(hourlyFromDaily).map((k) => ({
      openTimeMs: k.openTime,
      open: k.open,
      high: k.high,
      low: k.low,
      close: k.close,
      volume: k.volume,
    }));
  return { hourly, funding: market.funding, coverage: [] };
}

describe('trend shadow report', () => {
  it('computes realized metrics and finds no divergence against research', async () => {
    const { state, days } = await shadowRun(100);
    const metrics = realizedMetrics(days)!;
    expect(metrics.days).toBe(100);
    expect(metrics.returns).toBe(99);
    expect(metrics.sharpeCi).not.toBeNull();
    expect(metrics.endEquity).toBe(days.at(-1)!.equity);
    expect(metrics.fees).toBeGreaterThan(0);
    expect(metrics.maxDrawdown).toBeGreaterThanOrEqual(0);
    const tracking = trackingVsResearch(days, state, loadedData());
    expect(tracking.coveredDays).toBe(100);
    expect(tracking.maxEquityRelDiff).toBeLessThan(1e-9);
    expect(tracking.maxWeightDiff).toBeLessThan(1e-9);
    expect(tracking.divergentDays).toEqual([]);
    const text = formatTrendShadowReport({
      state,
      metrics,
      tracking,
      generatedAt: 'now',
    });
    expect(text).toContain('Sin divergencias');
    expect(text).toContain('Sharpe');
  });

  it('flags a divergence and days the public archives do not cover yet', async () => {
    const { state, days } = await shadowRun(30);
    const tampered = days.map((d, i) => (i === 10 ? { ...d, equity: d.equity * 1.01 } : d));
    const full = loadedData();
    const cutoff = days[25].dayOpenMs;
    const hourly: Record<string, Bar[]> = {};
    for (const symbol of symbols)
      hourly[symbol] = full.hourly[symbol].filter((bar) => bar.openTimeMs < cutoff);
    const data: LoadedData = { ...full, hourly };
    const tracking = trackingVsResearch(tampered, state, data);
    expect(tracking.divergentDays.map((d) => d.day)).toEqual([days[10].day]);
    expect(tracking.uncoveredDays).toHaveLength(5);
    const text = formatTrendShadowReport({
      state,
      metrics: realizedMetrics(selectDays(tampered, days[5].day)),
      tracking,
      generatedAt: 'now',
    });
    expect(text).toContain('DIVERGENCIA en 1 día(s)');
    expect(text).toContain('IC a partir de 60 días');
  });
});
