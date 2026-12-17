/**
 * Parity of the bot's trend-ensemble shadow with the research backtester (critical).
 *
 * The same public data goes (a) through the bot — fake public Binance port → 1h klines →
 * `TrendMarketDataSource` → `TrendEnsembleShadow` driven day by day by the clock, with a
 * restart and a multi-day downtime in the middle — and (b) through `runBacktest` with the
 * frozen `ens-1d-LS` (zero targets before the paper start, so both books start flat with
 * the same equity). Targets and the equity curve must agree within 1e-9 relative.
 *
 * Data: committed fixture of real daily bars + funding (BTC, ETH, SOL; 2020-06-01 →
 * 2021-03-27, SOL lists in the middle). Optionally, set TREND_PARITY_CACHE_DIR to the
 * shared data.binance.vision cache to repeat it on U12 over 2025-06 → 2025-11.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DAY_MS,
  HOUR_MS,
  buildPanel,
  loadFundingEvents,
  loadHourlyKlines,
  resampleBars,
} from './bars';
import { runBacktest, type Strategy } from './engine';
import { trendStrategy } from './strategies';
import { ENS_1D_LS } from './trendCandidate';
import { U12 } from './frozenCandidates';
import { TrendEnsembleStrategy } from '../../src/strategies/trend-ensemble/domain/TrendEnsembleStrategy';
import { TrendEnsembleShadow } from '../../src/strategies/trend-ensemble/application/TrendEnsembleShadow';
import { TrendMarketDataSource } from '../../src/strategies/trend-ensemble/application/TrendMarketDataSource';
import { TrendPaperStore } from '../../src/strategies/trend-ensemble/application/TrendPaperStore';
import {
  type FakeTrendMarket,
  FakeTrendPort,
  silentTrendLogger,
  trendMarketFromRows,
} from '../../src/testing/trendEnsembleFixtures';

const DELAY_MS = 120_000;
const EQUITY = 10_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function relativeDiff(a: number, b: number): number {
  return Math.abs(a - b) / Math.max(1, Math.abs(a), Math.abs(b));
}

/** Research run: frozen strategy, flat (zero targets) before the paper start bar. */
function researchRun(market: FakeTrendMarket, symbols: readonly string[], startIndex: number) {
  const bars: Record<string, (typeof market.bars)[string]> = {};
  for (const symbol of symbols) bars[symbol] = market.bars[symbol];
  const panel = buildPanel(bars, DAY_MS);
  const inner = trendStrategy(ENS_1D_LS.id, ENS_1D_LS.rules, ENS_1D_LS.longOnly);
  const strategy: Strategy = {
    name: 'ens-1d-LS-from-start',
    create(list) {
      const step = inner.create(list);
      // The inner step runs every bar (stateful signals); trading starts at startIndex.
      return (context) => {
        const targets = step(context);
        return context.index < startIndex ? {} : targets;
      };
    },
  };
  const result = runBacktest({
    panel,
    funding: market.funding,
    strategy,
    costs: ENS_1D_LS.costs,
    sizing: ENS_1D_LS.sizing,
    initialEquity: EQUITY,
  });
  return { panel, result };
}

function makeShadow(
  port: FakeTrendPort,
  dir: string,
  symbols: readonly string[],
  anchorMs: number,
) {
  return new TrendEnsembleShadow({
    strategy: new TrendEnsembleStrategy(),
    source: new TrendMarketDataSource({
      pageDelayMs: 0,
      port,
      dir: path.join(dir, 'market'),
      symbols,
      anchorMs,
      logger: silentTrendLogger,
    }),
    store: new TrendPaperStore(dir),
    clock: port,
    symbols,
    paperEquityUsdt: EQUITY,
    rebalanceDelayMs: DELAY_MS,
    logger: silentTrendLogger,
  });
}

async function botRun(
  market: FakeTrendMarket,
  symbols: readonly string[],
  firstDayMs: number,
  lastDayMs: number,
  options: { restartAtDayMs?: number; downtime?: readonly [number, number] } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'trend-parity-'));
  dirs.push(dir);
  const port = new FakeTrendPort(market);
  const anchorMs = Math.min(...symbols.map((s) => market.bars[s][0]?.openTimeMs ?? Infinity));
  let shadow = makeShadow(port, dir, symbols, anchorMs);
  for (let day = firstDayMs; day <= lastDayMs; day += DAY_MS) {
    if (day === options.restartAtDayMs) shadow = makeShadow(port, dir, symbols, anchorMs);
    const [downFrom, downTo] = options.downtime ?? [Infinity, -Infinity];
    if (day >= downFrom && day <= downTo) continue;
    port.nowMs = day + DAY_MS + DELAY_MS;
    const result = await shadow.runDue();
    expect(['PROCESSED', 'UP_TO_DATE']).toContain(result.status);
  }
  const store = new TrendPaperStore(dir);
  return { days: store.loadDays(), state: store.loadState()!, port };
}

function compare(
  market: FakeTrendMarket,
  symbols: readonly string[],
  days: Awaited<ReturnType<typeof botRun>>['days'],
  startIndex: number,
) {
  const { panel, result } = researchRun(market, symbols, startIndex);
  let maxEquity = 0;
  let maxWeight = 0;
  for (const record of days) {
    const t = Math.round((record.dayOpenMs - panel.openTimeMs[0]) / DAY_MS);
    maxEquity = Math.max(maxEquity, relativeDiff(record.equity, result.equity[t]));
    for (const symbol of symbols) {
      const research = result.weights[symbol][t + 1];
      maxWeight = Math.max(maxWeight, Math.abs(record.targets.weights[symbol] - research));
      expect(record.targets.signals[symbol]).toBe(result.signals[symbol][t]);
    }
  }
  return { maxEquity, maxWeight, result, panel };
}

const fixturePath = path.join(__dirname, 'fixtures', 'trend-parity-3sym-2020.json');

describe('trend-ensemble shadow vs research engine (committed real-data fixture)', () => {
  const raw = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const market = trendMarketFromRows(raw);
  const symbols: string[] = raw.symbols;
  const first = market.bars.BTCUSDT[0].openTimeMs;
  const last = market.bars.BTCUSDT[market.bars.BTCUSDT.length - 1].openTimeMs;
  const startIndex = 190;
  const startDay = first + startIndex * DAY_MS;
  // Last processable decision day: the next day's open must exist.
  const lastDecision = last - DAY_MS;

  it('produces the same targets and equity curve day by day', async () => {
    const { days, state } = await botRun(market, symbols, startDay, lastDecision);
    expect(days).toHaveLength((lastDecision - startDay) / DAY_MS + 1);
    expect(state.firstDecisionDayMs).toBe(startDay);
    const { maxEquity, maxWeight, result } = compare(market, symbols, days, startIndex);
    expect(maxEquity).toBeLessThan(1e-9);
    expect(maxWeight).toBeLessThan(1e-12);
    // The paper portfolio really traded (incl. SOL after its listing) and paid funding.
    expect(state.totals.fills).toBeGreaterThan(20);
    expect(Math.abs(state.totals.funding)).toBeGreaterThan(0);
    expect(days.some((d) => d.execution.fills.some((f) => f.symbol === 'SOLUSDT'))).toBe(true);
    // Equity moved away from the start: the comparison is not trivial.
    const lastT = Math.round((days.at(-1)!.dayOpenMs - first) / DAY_MS);
    expect(Math.abs(result.equity[lastT] / EQUITY - 1)).toBeGreaterThan(0.01);
  });

  it('stays identical across a restart and a 9-day downtime (catch-up in order)', async () => {
    const restart = startDay + 30 * DAY_MS;
    const downtime = [startDay + 50 * DAY_MS, startDay + 58 * DAY_MS] as const;
    const { days } = await botRun(market, symbols, startDay, lastDecision, {
      restartAtDayMs: restart,
      downtime,
    });
    expect(days).toHaveLength((lastDecision - startDay) / DAY_MS + 1);
    const caughtUp = days.find((d) => d.dayOpenMs === downtime[0])!;
    expect(Object.values(caughtUp.execution.priceSources)).toContain('PANEL_OPEN');
    const { maxEquity, maxWeight } = compare(market, symbols, days, startIndex);
    expect(maxEquity).toBeLessThan(1e-9);
    expect(maxWeight).toBeLessThan(1e-12);
  });
});

describe('trend-ensemble shadow vs research engine (missing data)', () => {
  it('forward-fills a day with a missing hour exactly as research does', async () => {
    const raw = JSON.parse(readFileSync(fixturePath, 'utf8'));
    const market = trendMarketFromRows(raw);
    const symbols: string[] = raw.symbols;
    const first = market.bars.BTCUSDT[0].openTimeMs;
    const startIndex = 190;
    const startDay = first + startIndex * DAY_MS;
    const gapDay = startDay + 20 * DAY_MS;
    const dir = mkdtempSync(path.join(tmpdir(), 'trend-parity-gap-'));
    dirs.push(dir);
    const port = new FakeTrendPort(market);
    // ETH loses its 13:00 kline on gapDay: the day is incomplete, research drops it.
    port.droppedHours.add(`ETHUSDT@${gapDay + 13 * HOUR_MS}`);
    const shadow = makeShadow(port, dir, symbols, first);
    for (let day = startDay; day <= startDay + 40 * DAY_MS; day += DAY_MS) {
      port.nowMs = day + DAY_MS + DELAY_MS;
      expect((await shadow.runDue()).status).toBe('PROCESSED');
    }
    const days = new TrendPaperStore(dir).loadDays();
    const researchMarket: FakeTrendMarket = {
      ...market,
      bars: {
        ...market.bars,
        ETHUSDT: market.bars.ETHUSDT.filter((bar) => bar.openTimeMs !== gapDay),
      },
    };
    const { maxEquity, maxWeight, panel } = compare(researchMarket, symbols, days, startIndex);
    expect(maxEquity).toBeLessThan(1e-9);
    expect(maxWeight).toBeLessThan(1e-12);
    // The gap day is forward-filled (OHLC = previous close) in both.
    const t = Math.round((gapDay - first) / DAY_MS);
    expect(panel.series.ETHUSDT.close[t]).toBe(panel.series.ETHUSDT.close[t - 1]);
  });
});

const cacheDir = process.env.TREND_PARITY_CACHE_DIR;
describe.skipIf(!cacheDir || !existsSync(cacheDir))(
  'trend-ensemble shadow vs research engine (shared public cache, U12)',
  () => {
    it('matches on U12 from 2020-01-01 with paper start 2025-06-01', async () => {
      const bars: Record<string, ReturnType<typeof resampleBars>> = {};
      const funding: FakeTrendMarket['funding'] = {};
      const mutableFunding = funding as Record<string, ReturnType<typeof loadFundingEvents>>;
      for (const symbol of U12) {
        bars[symbol] = resampleBars(
          loadHourlyKlines(cacheDir!, symbol, '2020-01-01', '2025-11-30'),
          HOUR_MS,
          DAY_MS,
        );
        mutableFunding[symbol] = loadFundingEvents(cacheDir!, symbol, '2020-01-01', '2025-11-30');
      }
      const market: FakeTrendMarket = { bars, funding };
      const first = Date.parse('2020-01-01T00:00:00Z');
      const startDay = Date.parse('2025-06-01T00:00:00Z');
      const { days } = await botRun(market, U12, startDay, Date.parse('2025-11-29T00:00:00Z'));
      expect(days.length).toBeGreaterThan(150);
      const { maxEquity, maxWeight } = compare(
        market,
        U12,
        days,
        Math.round((startDay - first) / DAY_MS),
      );
      expect(maxEquity).toBeLessThan(1e-9);
      expect(maxWeight).toBeLessThan(1e-12);
    }, 300_000);
  },
);
