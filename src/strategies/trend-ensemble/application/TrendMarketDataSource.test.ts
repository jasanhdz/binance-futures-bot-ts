import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DAY_MS, HOUR_MS } from '../domain/TrendBars';
import { TrendMarketDataSource } from './TrendMarketDataSource';
import {
  FakeTrendPort,
  silentTrendLogger,
  syntheticTrendMarket,
} from '../../../testing/trendEnsembleFixtures';

const FROM = Date.parse('2024-01-01T00:00:00Z');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function make(port: FakeTrendPort, dir?: string) {
  const root = dir ?? mkdtempSync(path.join(tmpdir(), 'trend-source-'));
  if (!dir) dirs.push(root);
  return {
    dir: root,
    source: new TrendMarketDataSource({
      pageDelayMs: 0,
      port,
      dir: root,
      symbols: ['BTCUSDT', 'SOLUSDT'],
      anchorMs: FROM,
      logger: silentTrendLogger,
    }),
  };
}

describe('TrendMarketDataSource', () => {
  const market = syntheticTrendMarket({
    symbols: ['BTCUSDT', 'SOLUSDT'],
    fromMs: FROM,
    days: 120,
    listingDay: { SOLUSDT: 70 },
  });

  it('pages 1h klines from the anchor and caches only final complete days', async () => {
    const port = new FakeTrendPort(market);
    port.nowMs = FROM + 100 * DAY_MS + 5 * 60_000;
    const { source } = make(port);
    await source.syncBars();
    // 100 days × 24 h = 2400 hours: two pages of 1500 for BTC.
    expect(port.calls.klines).toBeGreaterThanOrEqual(3);
    expect(source.dailyBars('BTCUSDT')).toHaveLength(100);
    expect(source.dailyBars('BTCUSDT')).toEqual(market.bars.BTCUSDT.slice(0, 100));
    expect(source.barsThroughMs('BTCUSDT')).toBe(FROM + 100 * DAY_MS);
    // SOL lists on day 70: Binance answers from the listing.
    expect(source.dailyBars('SOLUSDT')[0].openTimeMs).toBe(FROM + 70 * DAY_MS);
    expect(source.nextOpen('BTCUSDT', FROM + 100 * DAY_MS)?.open).toBe(
      market.bars.BTCUSDT[100].open,
    );
  });

  it('resumes from its disk cache and only downloads new hours', async () => {
    const port = new FakeTrendPort(market);
    port.nowMs = FROM + 100 * DAY_MS + 5 * 60_000;
    const first = make(port);
    await first.source.syncBars();
    const calls = port.calls.klines;
    port.nowMs += DAY_MS;
    const second = make(port, first.dir);
    await second.source.syncBars();
    expect(port.calls.klines - calls).toBe(2);
    expect(second.source.dailyBars('BTCUSDT')).toHaveLength(101);
  });

  it('never finalizes a day before a kline of a later day exists (no fake missing hours)', async () => {
    const port = new FakeTrendPort(market);
    port.nowMs = FROM + 100 * DAY_MS - HOUR_MS; // 23:00 kline of day 99 just opened
    const { source } = make(port);
    await source.syncBars();
    expect(source.barsThroughMs('BTCUSDT')).toBe(FROM + 99 * DAY_MS);
    expect(source.incompleteDays('BTCUSDT')).toEqual([]);
  });

  it('drops a final day with a missing hour (the panel forward-fills it, as research)', async () => {
    const port = new FakeTrendPort(market);
    port.droppedHours.add(`BTCUSDT@${FROM + 50 * DAY_MS + 3 * HOUR_MS}`);
    port.nowMs = FROM + 100 * DAY_MS + 5 * 60_000;
    const { source } = make(port);
    await source.syncBars();
    expect(source.dailyBars('BTCUSDT')).toHaveLength(99);
    expect(source.incompleteDays('BTCUSDT')).toEqual([FROM + 50 * DAY_MS]);
  });

  it('caches funding events with minute-rounded timestamps', async () => {
    const port = new FakeTrendPort(market);
    port.nowMs = FROM + 100 * DAY_MS + 5 * 60_000;
    const { source } = make(port);
    await source.syncFunding(FROM + 90 * DAY_MS);
    const events = source.fundingEvents('BTCUSDT', FROM + 95 * DAY_MS, FROM + 96 * DAY_MS);
    expect(events.map((e) => (e.timeMs - FROM - 95 * DAY_MS) / HOUR_MS)).toEqual([8, 16, 24]);
    expect(source.lastFundingTimeMs('BTCUSDT')).toBe(FROM + 100 * DAY_MS);
  });
});
