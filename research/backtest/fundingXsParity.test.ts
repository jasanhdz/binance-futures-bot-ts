/**
 * Parity of the bot's funding-xs shadow with the research backtester (critical).
 *
 * The same public data goes (a) through the bot — fake public Binance port → 1h klines +
 * funding → `PublicDailyMarketDataSource` (history from a recent anchor, funding from 14 days
 * before the paper start) → `FundingXsShadow` driven day by day by the clock, with a restart
 * and a multi-day downtime in the middle — and (b) through `runBacktest` with the frozen
 * `xs-7d-r1d` exactly as the funding study and the monitor run it (full history, zero targets
 * before the paper start, same equity). Targets and the equity curve must agree within 1e-9.
 *
 * Data: committed fixture of real daily bars + funding (7 symbols of U12, 2024-01-01 →
 * 2024-04-30, k = 2 per leg). Optionally, set FUNDING_XS_PARITY_CACHE_DIR to the shared
 * data.binance.vision cache to repeat it on U12 over 2025-06 → 2025-11.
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
import { xsCarryStrategy } from './funding';
import { U12, XS_7D_R1D } from './frozenCandidates';
import { FundingXsStrategy } from '../../src/strategies/funding-xs/domain/FundingXsStrategy';
import {
  FundingXsMarketDataSource,
  FundingXsShadow,
} from '../../src/strategies/funding-xs/application/FundingXsShadow';
import { PaperPortfolioStore } from '../../src/strategies/portfolio/application/PaperPortfolioStore';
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

/** Research run: frozen xs-7d-r1d on the full history, flat before the paper start bar. */
function researchRun(market: FakeTrendMarket, symbols: readonly string[], startIndex: number) {
  const bars: Record<string, (typeof market.bars)[string]> = {};
  for (const symbol of symbols) bars[symbol] = market.bars[symbol];
  const panel = buildPanel(bars, DAY_MS);
  const inner = xsCarryStrategy(XS_7D_R1D.id, {
    lookbackDays: XS_7D_R1D.lookbackDays,
    grossWeight: XS_7D_R1D.grossWeight,
    fraction: XS_7D_R1D.fraction,
  });
  const strategy: Strategy = {
    name: 'xs-7d-r1d-from-start',
    create(list) {
      const step = inner.create(list);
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
    costs: XS_7D_R1D.costs,
    sizing: XS_7D_R1D.sizing,
    rebalanceEveryBars: XS_7D_R1D.rebalanceEvery,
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
  return new FundingXsShadow({
    strategy: new FundingXsStrategy(),
    source: new FundingXsMarketDataSource({
      pageDelayMs: 0,
      port,
      dir: path.join(dir, 'market'),
      symbols,
      anchorMs,
      logger: silentTrendLogger,
    }),
    store: new PaperPortfolioStore(dir),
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
  anchorMs: number,
  options: { restartAtDayMs?: number; downtime?: readonly [number, number] } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'funding-xs-parity-'));
  dirs.push(dir);
  const port = new FakeTrendPort(market);
  let shadow = makeShadow(port, dir, symbols, anchorMs);
  for (let day = firstDayMs; day <= lastDayMs; day += DAY_MS) {
    if (day === options.restartAtDayMs) shadow = makeShadow(port, dir, symbols, anchorMs);
    const [downFrom, downTo] = options.downtime ?? [Infinity, -Infinity];
    if (day >= downFrom && day <= downTo) continue;
    port.nowMs = day + DAY_MS + DELAY_MS;
    const result = await shadow.runDue();
    expect(['PROCESSED', 'UP_TO_DATE']).toContain(result.status);
  }
  const store = new PaperPortfolioStore(dir);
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

const fixturePath = path.join(__dirname, 'fixtures', 'funding-xs-parity-7sym-2024.json');

describe('funding-xs shadow vs research engine (committed real-data fixture)', () => {
  const raw = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const market = trendMarketFromRows(raw);
  const symbols: string[] = raw.symbols;
  const first = market.bars.BTCUSDT[0].openTimeMs;
  const last = market.bars.BTCUSDT[market.bars.BTCUSDT.length - 1].openTimeMs;
  const startIndex = 30;
  const startDay = first + startIndex * DAY_MS;
  // The bot keeps only recent history: its kline cache starts 10 days before the paper.
  const anchorMs = startDay - 10 * DAY_MS;
  const lastDecision = last - DAY_MS;

  it('produces the same targets and equity curve day by day', async () => {
    const { days, state } = await botRun(market, symbols, startDay, lastDecision, anchorMs);
    expect(days).toHaveLength((lastDecision - startDay) / DAY_MS + 1);
    expect(state.strategy).toBe('FUNDING_XS');
    expect(state.firstDecisionDayMs).toBe(startDay);
    const { maxEquity, maxWeight, result } = compare(market, symbols, days, startIndex);
    expect(maxEquity).toBeLessThan(1e-9);
    expect(maxWeight).toBeLessThan(1e-12);
    // Dollar-neutral book with 2 names per leg, really trading and paying/receiving funding.
    const first = days[0];
    expect(Object.values(first.targets.weights).filter((w) => w > 0)).toEqual([0.25, 0.25]);
    expect(Object.values(first.targets.weights).filter((w) => w < 0)).toEqual([-0.25, -0.25]);
    expect(state.totals.fills).toBeGreaterThan(10);
    expect(Math.abs(state.totals.funding)).toBeGreaterThan(0);
    const lastT = Math.round((days.at(-1)!.dayOpenMs - first.dayOpenMs) / DAY_MS) + startIndex;
    expect(Math.abs(result.equity[lastT] / EQUITY - 1)).toBeGreaterThan(0.005);
  });

  it('stays identical across a restart and a 9-day downtime (catch-up in order)', async () => {
    const restart = startDay + 20 * DAY_MS;
    const downtime = [startDay + 40 * DAY_MS, startDay + 48 * DAY_MS] as const;
    const { days } = await botRun(market, symbols, startDay, lastDecision, anchorMs, {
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

  it('is idempotent: running the same day twice changes nothing', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'funding-xs-idem-'));
    dirs.push(dir);
    const port = new FakeTrendPort(market);
    const shadow = makeShadow(port, dir, symbols, anchorMs);
    port.nowMs = startDay + DAY_MS + DELAY_MS;
    expect((await shadow.runDue()).status).toBe('PROCESSED');
    expect((await shadow.runDue()).status).toBe('UP_TO_DATE');
    expect(new PaperPortfolioStore(dir).loadDays()).toHaveLength(1);
  });
});

const cacheDir = process.env.FUNDING_XS_PARITY_CACHE_DIR;
describe.skipIf(!cacheDir || !existsSync(cacheDir))(
  'funding-xs shadow vs research engine (shared public cache, U12)',
  () => {
    it('matches on U12 (research from 2020-01-01) with paper start 2025-06-01', async () => {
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
      const { days } = await botRun(
        market,
        U12,
        startDay,
        Date.parse('2025-11-29T00:00:00Z'),
        startDay - 30 * DAY_MS,
      );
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
