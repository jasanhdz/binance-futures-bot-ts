/**
 * research:backtest:reversal-study — runs the pre-registered reversal-after-extremes study
 * v1 (docs/research/reports/2026-12-reversal-v1.md, hypothesis H4) on cached public data
 * and writes CSVs plus a markdown summary. Offline: download the data first.
 */
import { DEFAULT_CACHE_DIR, dayRange, loadMetricsDays } from '../data/binance-public';
import type { FundingEvent } from '../lib/costs';
import {
  type BlockedValue,
  blockBootstrapCi,
  expectedMaxSharpe,
  mean,
  probabilisticSharpe,
  quantile,
  seededRandom,
} from '../lib/stats';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { DAY_MS, HOUR_MS } from './bars';
import { percentileRank } from './controls';
import { loadData, panelAt } from './data';
import { type BacktestResult, type SizingConfig, type Strategy, runBacktest } from './engine';
import { xsCarryStrategy } from './funding';
import { annualizedSharpe, dailyEquity, drawdownStats } from './metrics';
import { type Row, markdownTable, num, pct, toCsv, writeOutput } from './report';
import {
  type EventSpec,
  type HourlySeries,
  type OpenInterestSeries,
  type ReversalEvent,
  type SimulatedTrade,
  type TradeCosts,
  dailyPortfolioReturns,
  detectEvents,
  eventPath,
  fundingCumulative,
  hourlySeries,
  randomTimeIndexes,
  rollingVol,
  simulateTrade,
} from './reversal';
import { type TrendRule, trendStrategy } from './strategies';

const HELP = `
Usage: npm run research:backtest:reversal-study -- [options]

Runs the pre-registered reversal-after-extremes study v1 (hypothesis H4): price shocks
(E1), shocks with an open-interest flush (E2) and shocks against crowded funding (E3) on
12 USD-M perpetuals (1h bars), faded at the next open and held 4/12/24 h with and without
a volatility stop (42 cells). Reports event counts, event-study paths, all cells IS/OOS,
random-time / random-side / momentum controls, yearly tables, drawdowns, cost share, cost
sensitivity, correlations with the frozen candidates ens-1d-LS and xs-7d-r1d, the
deflated Sharpe and the pre-registered criteria. Offline: reads cached public data only.

Download first:
  S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
  npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind metrics --symbols $S --from 2020-09-01 --to 2026-11-30

Options:
  --cache-dir <dir>     public data cache (default research/data/cache/binance-public)
  --out-dir <dir>       outputs (default research/data/cache/reports/reversal-v1)
  --seeds <n>           random-control seeds per cell (default 200, pre-registered)
  --help                show this help

Outputs: coverage.csv, oi-coverage.csv, events.csv, event-counts.csv, event-study.csv,
cells.csv, controls.csv, yearly.csv, sensitivity.csv, symbols.csv, correlations.csv,
criteria.csv, trades-<primary>.csv, equity-<primary>.csv, summary.md.
`;

const U12 = [
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'LINKUSDT',
  'LTCUSDT',
  'AVAXUSDT',
  'DOTUSDT',
  'TRXUSDT',
];
const DATA_FROM = '2020-01-01';
const DATA_TO = '2026-11-30';
const OI_FROM = '2020-09-01';
const IS: readonly [string, string] = ['2020-01-01', '2023-12-31'];
const OOS: readonly [string, string] = ['2024-01-01', '2026-11-30'];
const OOS_YEARS = ['2024', '2025', '2026'];
const BOOTSTRAP = { iterations: 2000, seed: 1 };
const VOL_LOOKBACK_HOURS = 720;
const COOLDOWN_HOURS = 24;
const HOLDS = [4, 12, 24] as const;
const STOP_SIGMAS = 2;
/** Notional per trade as a fraction of equity: 12 symbols × 1/6 = 2× gross at most. */
const WEIGHT = 1 / 6;
const MIN_OOS_TRADES = 100;
const PATH_HOURS = 48;
const PATH_CI_HOURS = [1, 2, 4, 8, 12, 24, 36, 48];
const PRIMARIES = ['E1-k3-4h-H12', 'E2-k3-4h-H12'];
/** Two primaries → C1 is checked at 97.5 % (Bonferroni over the two). */
const PRIMARY_CONFIDENCE = 0.975;

interface CostScenario {
  readonly id: string;
  readonly costs: TradeCosts;
}
const BASE_COSTS: TradeCosts = { feeBps: 5, slippageBps: 5, fundingMultiplier: 1 };
const SCENARIOS: readonly CostScenario[] = [
  { id: 'base', costs: BASE_COSTS },
  { id: 'fee2x', costs: { ...BASE_COSTS, feeBps: 10 } },
  { id: 'slip10', costs: { ...BASE_COSTS, slippageBps: 10 } },
  { id: 'fee2x-slip10', costs: { ...BASE_COSTS, feeBps: 10, slippageBps: 10 } },
  { id: 'funding0', costs: { ...BASE_COSTS, fundingMultiplier: 0 } },
  { id: 'gross', costs: { feeBps: 0, slippageBps: 0, fundingMultiplier: 0 } },
];

function studySpecs(): EventSpec[] {
  const base = { volLookbackHours: VOL_LOOKBACK_HOURS, cooldownHours: COOLDOWN_HOURS };
  const specs: EventSpec[] = [];
  for (const k of [3, 4]) {
    for (const w of [1, 4]) {
      specs.push({ ...base, id: `E1-k${k}-${w}h`, family: 'E1', k, windowHours: w });
    }
  }
  for (const w of [1, 4]) {
    specs.push({ ...base, id: `E2-k3-${w}h`, family: 'E2', k: 3, windowHours: w, oiDrop: 0.03 });
  }
  specs.push({ ...base, id: 'E3-k2-4h', family: 'E3', k: 2, windowHours: 4, fundingTail: 0.05 });
  return specs;
}

interface Cell {
  readonly id: string;
  readonly spec: EventSpec;
  readonly hold: number;
  readonly stop: boolean;
}

function studyCells(specs: readonly EventSpec[]): Cell[] {
  const cells: Cell[] = [];
  for (const stop of [false, true]) {
    for (const spec of specs) {
      for (const hold of HOLDS) {
        cells.push({ id: `${spec.id}-H${hold}${stop ? '-stop' : ''}`, spec, hold, stop });
      }
    }
  }
  return cells;
}

/** The frozen trend candidate (trend study v1). */
const ENS_RULES: readonly TrendRule[] = [
  { kind: 'tsmom', lookback: 20 },
  { kind: 'tsmom', lookback: 60 },
  { kind: 'tsmom', lookback: 120 },
  { kind: 'donchian', entry: 20, exit: 10 },
  { kind: 'donchian', entry: 55, exit: 20 },
  { kind: 'ema', fast: 20, slow: 100 },
];
const TREND_SIZING: Partial<SizingConfig> = {
  mode: 'volTarget',
  targetVol: 0.2,
  volLookbackBars: 60,
  covarianceEveryBars: 1,
  portfolioScaling: true,
  maxGrossLeverage: 2,
  rebalanceBand: 0.25,
};
const FIXED_SIZING: Partial<SizingConfig> = {
  mode: 'fixed',
  maxGrossLeverage: 2,
  rebalanceBand: 0.25,
};

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const inPeriod = (day: string, period: readonly [string, string]): boolean =>
  day >= period[0] && day <= period[1];

interface Context {
  readonly series: Readonly<Record<string, HourlySeries>>;
  readonly funding: Readonly<Record<string, readonly FundingEvent[]>>;
  readonly cumFunding: Readonly<Record<string, Float64Array>>;
}

function tradeFor(
  context: Context,
  event: { symbol: string; index: number; side: 1 | -1; sigma: number },
  cell: Cell,
  costs: TradeCosts,
): SimulatedTrade | undefined {
  const stopFraction = cell.stop ? STOP_SIGMAS * event.sigma * Math.sqrt(cell.hold) : undefined;
  return simulateTrade(
    context.series[event.symbol],
    context.cumFunding[event.symbol],
    event.index,
    event.side,
    cell.hold,
    costs,
    stopFraction,
  );
}

const entryDay = (trade: SimulatedTrade): string => dayOfMs(trade.entryTimeMs);

function periodTrades(
  trades: readonly SimulatedTrade[],
  period: readonly [string, string],
): SimulatedTrade[] {
  return trades.filter((trade) => inPeriod(entryDay(trade), period));
}

/** Month-block bootstrap CI of the mean of per-trade values (blocks = entry month). */
function tradeCi(
  trades: readonly SimulatedTrade[],
  value: (t: SimulatedTrade) => number,
  confidence = 0.95,
) {
  const blocked: BlockedValue[] = trades.map((trade) => ({
    block: entryDay(trade).slice(0, 7),
    value: value(trade),
  }));
  if (blocked.length === 0) {
    return { estimate: Number.NaN, low: Number.NaN, high: Number.NaN, blocks: 0, n: 0 };
  }
  return blockBootstrapCi(blocked, { ...BOOTSTRAP, confidence });
}

interface PeriodStats {
  readonly n: number;
  readonly meanNet: number;
  readonly netLow: number;
  readonly netHigh: number;
  readonly meanGross: number;
  readonly grossLow: number;
  readonly grossHigh: number;
  readonly meanFunding: number;
  readonly winRate: number;
  readonly stopRate: number;
  /** (fees + slippage) / (gross price PnL − funding paid); NaN when that is ≤ 0. */
  readonly costShare: number;
  readonly totalReturn: number;
  readonly sharpe: number;
  readonly maxDrawdown: number;
  readonly exposure: number;
  readonly dailyReturns: readonly number[];
  readonly days: readonly string[];
}

function periodStats(
  context: Context,
  trades: readonly SimulatedTrade[],
  period: readonly [string, string],
  costs: TradeCosts,
): PeriodStats {
  const selected = periodTrades(trades, period);
  const net = tradeCi(selected, (t) => t.netBps);
  const gross = tradeCi(selected, (t) => t.grossBps);
  const preCost = selected.reduce((acc, t) => acc + t.grossBps - t.fundingBps, 0);
  const tradingCosts = selected.reduce((acc, t) => acc + t.feesBps + t.slippageBps, 0);
  const portfolio = dailyPortfolioReturns(
    selected,
    context.series,
    context.funding,
    WEIGHT,
    costs,
    period[0],
    period[1],
  );
  const equity = [1];
  for (const r of portfolio.returns) equity.push(equity[equity.length - 1] * (1 + r));
  const hoursInMarket = selected.reduce((acc, t) => acc + (t.exitIndex - t.entryIndex), 0);
  return {
    n: selected.length,
    meanNet: net.estimate,
    netLow: net.low,
    netHigh: net.high,
    meanGross: gross.estimate,
    grossLow: gross.low,
    grossHigh: gross.high,
    meanFunding: mean(selected.map((t) => t.fundingBps)),
    winRate: selected.filter((t) => t.netBps > 0).length / Math.max(1, selected.length),
    stopRate: selected.filter((t) => t.stopped).length / Math.max(1, selected.length),
    costShare: preCost > 0 ? tradingCosts / preCost : Number.NaN,
    totalReturn: equity[equity.length - 1] - 1,
    sharpe: annualizedSharpe(portfolio.returns),
    maxDrawdown: drawdownStats(['start', ...portfolio.days], equity).maxDrawdown,
    exposure: (hoursInMarket * WEIGHT) / (portfolio.days.length * 24),
    dailyReturns: portfolio.returns,
    days: portfolio.days,
  };
}

function statsRow(prefix: string, s: PeriodStats): Row {
  return {
    [`${prefix}_n`]: s.n,
    [`${prefix}_mean_net_bps`]: s.meanNet,
    [`${prefix}_net_ci_low`]: s.netLow,
    [`${prefix}_net_ci_high`]: s.netHigh,
    [`${prefix}_mean_gross_bps`]: s.meanGross,
    [`${prefix}_gross_ci_low`]: s.grossLow,
    [`${prefix}_gross_ci_high`]: s.grossHigh,
    [`${prefix}_mean_funding_paid_bps`]: s.meanFunding,
    [`${prefix}_win_rate`]: s.winRate,
    [`${prefix}_stop_rate`]: s.stopRate,
    [`${prefix}_cost_share`]: s.costShare,
    [`${prefix}_total_return`]: s.totalReturn,
    [`${prefix}_sharpe`]: s.sharpe,
    [`${prefix}_max_drawdown`]: s.maxDrawdown,
    [`${prefix}_avg_gross_exposure`]: s.exposure,
  };
}

function correlation(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  const ma = mean(a.slice(0, n));
  const mb = mean(b.slice(0, n));
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i += 1) {
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : Number.NaN;
}

function dailyReturnMap(result: BacktestResult): Map<string, number> {
  const series = dailyEquity(result);
  const map = new Map<string, number>();
  for (let i = 1; i < series.days.length; i += 1) {
    map.set(series.days[i], series.equity[i] / series.equity[i - 1] - 1);
  }
  return map;
}

function openInterestSeries(cacheDir: string, symbol: string): OpenInterestSeries {
  const rows = loadMetricsDays(cacheDir, symbol, dayRange(OI_FROM, DATA_TO));
  const valid = rows.filter((row) => row.openInterest > 0);
  return {
    timeMs: Float64Array.from(valid.map((row) => row.timeMs)),
    openInterest: Float64Array.from(valid.map((row) => row.openInterest)),
  };
}

function oiCoverage(symbol: string, oi: OpenInterestSeries): Row {
  const n = oi.timeMs.length;
  if (n === 0) return { symbol, first_day: '', last_day: '', snapshots: 0 };
  const first = oi.timeMs[0];
  const last = oi.timeMs[n - 1];
  const expected = Math.round((last - first) / 300_000) + 1;
  let maxGapMs = 0;
  let gaps30m = 0;
  for (let i = 1; i < n; i += 1) {
    const gap = oi.timeMs[i] - oi.timeMs[i - 1];
    maxGapMs = Math.max(maxGapMs, gap);
    if (gap > 30 * 60_000) gaps30m += 1;
  }
  return {
    symbol,
    first_day: dayOfMs(first),
    last_day: dayOfMs(last),
    snapshots: n,
    expected_5m_snapshots: expected,
    coverage: n / expected,
    gaps_over_30m: gaps30m,
    max_gap_hours: maxGapMs / HOUR_MS,
  };
}

function log(message: string): void {
  process.stderr.write(`[reversal-study] ${message}\n`);
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir =
    optionValue(argv, '--out-dir') ??
    DEFAULT_CACHE_DIR.replace(/binance-public$/, 'reports/reversal-v1');
  const seeds = Number(optionValue(argv, '--seeds') ?? '200');
  const specs = studySpecs();
  const cells = studyCells(specs);
  const bonferroniConfidence = 1 - 0.05 / cells.length;

  // ---------------------------------------------------------------- data
  log(`loading klines and funding from ${cacheDir}`);
  const data = loadData(cacheDir, U12, DATA_FROM, DATA_TO);
  writeOutput(outDir, 'coverage.csv', toCsv(data.coverage.map((c) => ({ ...c }))));
  const panel = panelAt(data, U12, HOUR_MS);
  const series: Record<string, HourlySeries> = {};
  const cumFunding: Record<string, Float64Array> = {};
  const vol: Record<string, Float64Array> = {};
  const oi: Record<string, OpenInterestSeries> = {};
  const oiRows: Row[] = [];
  for (const symbol of U12) {
    series[symbol] = hourlySeries(panel, symbol);
    cumFunding[symbol] = fundingCumulative(series[symbol], data.funding[symbol]);
    vol[symbol] = rollingVol(series[symbol], VOL_LOOKBACK_HOURS);
    oi[symbol] = openInterestSeries(cacheDir, symbol);
    oiRows.push(oiCoverage(symbol, oi[symbol]));
    const c = data.coverage.find((x) => x.symbol === symbol)!;
    log(
      `${symbol}: klines ${c.firstDay} → ${c.lastDay} (${c.missingHours} missing h), ` +
        `${c.fundingEvents} funding, OI ${String(oiRows[oiRows.length - 1].first_day)} (${oi[symbol].timeMs.length} snapshots)`,
    );
  }
  writeOutput(outDir, 'oi-coverage.csv', toCsv(oiRows));
  const context: Context = { series, funding: data.funding, cumFunding };
  const maxHold = Math.max(...HOLDS, PATH_HOURS);

  // ---------------------------------------------------------------- events
  const eventsBySpec = new Map<string, ReversalEvent[]>();
  const eventRows: Row[] = [];
  const countRows: Row[] = [];
  for (const spec of specs) {
    const all: ReversalEvent[] = [];
    for (const symbol of U12) {
      all.push(
        ...detectEvents(series[symbol], spec, {
          vol: vol[symbol],
          openInterest: oi[symbol],
          funding: data.funding[symbol],
          maxHoldHours: maxHold,
        }),
      );
    }
    all.sort((a, b) => a.timeMs - b.timeMs || a.symbol.localeCompare(b.symbol));
    eventsBySpec.set(spec.id, all);
    for (const e of all) {
      eventRows.push({
        spec: spec.id,
        symbol: e.symbol,
        decision_time: new Date(e.timeMs).toISOString(),
        side: e.side,
        window_return: e.windowReturn,
        z: e.z,
        sigma_1h: e.sigma,
        oi_change: e.oiChange,
        funding_rate: e.fundingRate,
      });
    }
    const years = [...new Set(all.map((e) => dayOfMs(e.timeMs).slice(0, 4)))].sort();
    const byYear: Record<string, number> = {};
    for (const year of years) {
      byYear[`y${year}`] = all.filter((e) => dayOfMs(e.timeMs).startsWith(year)).length;
    }
    countRows.push({
      spec: spec.id,
      total: all.length,
      is: all.filter((e) => inPeriod(dayOfMs(e.timeMs), IS)).length,
      oos: all.filter((e) => inPeriod(dayOfMs(e.timeMs), OOS)).length,
      long: all.filter((e) => e.side === 1).length,
      short: all.filter((e) => e.side === -1).length,
      symbols_with_events: new Set(all.map((e) => e.symbol)).size,
      max_events_same_hour: Math.max(0, ...[...countBy(all.map((e) => String(e.timeMs))).values()]),
      mean_abs_z: mean(all.map((e) => Math.abs(e.z))),
      mean_fade_signed_shock_bps: mean(all.map((e) => e.side * e.windowReturn * 10_000)),
      ...byYear,
    });
    log(`${spec.id}: ${all.length} events (OOS ${countRows[countRows.length - 1].oos})`);
  }
  writeOutput(outDir, 'events.csv', toCsv(eventRows));
  writeOutput(outDir, 'event-counts.csv', toCsv(countRows));

  // ---------------------------------------------------------------- event study
  const studyRows: Row[] = [];
  for (const spec of specs) {
    const events = eventsBySpec.get(spec.id)!;
    for (const [label, period] of [
      ['IS', IS],
      ['OOS', OOS],
    ] as const) {
      const selected = events.filter((e) => inPeriod(dayOfMs(e.timeMs), period));
      const paths = selected.map((e) => eventPath(series[e.symbol], e.index, e.side, PATH_HOURS));
      for (let h = 1; h <= PATH_HOURS; h += 1) {
        const values: BlockedValue[] = [];
        selected.forEach((e, i) => {
          const v = paths[i][h - 1];
          if (Number.isFinite(v)) values.push({ block: dayOfMs(e.timeMs).slice(0, 7), value: v });
        });
        const withCi = PATH_CI_HOURS.includes(h) && values.length > 1;
        const interval = withCi ? blockBootstrapCi(values, BOOTSTRAP) : undefined;
        studyRows.push({
          spec: spec.id,
          period: label,
          hour: h,
          n: values.length,
          mean_fade_bps: mean(values.map((v) => v.value)),
          ci_low: interval?.low,
          ci_high: interval?.high,
        });
      }
    }
  }
  writeOutput(outDir, 'event-study.csv', toCsv(studyRows));
  log('event study written');

  // ---------------------------------------------------------------- cells
  interface Outcome {
    readonly cell: Cell;
    readonly trades: SimulatedTrade[];
    readonly is: PeriodStats;
    readonly oos: PeriodStats;
    readonly yearly: Map<string, { n: number; meanNet: number }>;
  }
  const outcomes: Outcome[] = [];
  const cellRows: Row[] = [];
  const yearlyRows: Row[] = [];
  for (const cell of cells) {
    const events = eventsBySpec.get(cell.spec.id)!;
    const trades = events
      .map((e) => tradeFor(context, e, cell, BASE_COSTS))
      .filter((t): t is SimulatedTrade => t !== undefined);
    const is = periodStats(context, trades, IS, BASE_COSTS);
    const oos = periodStats(context, trades, OOS, BASE_COSTS);
    const yearly = new Map<string, { n: number; meanNet: number }>();
    for (const year of ['2020', '2021', '2022', '2023', '2024', '2025', '2026']) {
      const selected = trades.filter((t) => entryDay(t).startsWith(year));
      const portfolio = periodStats(
        context,
        trades,
        [`${year}-01-01`, `${year}-12-31`],
        BASE_COSTS,
      );
      yearly.set(year, { n: selected.length, meanNet: mean(selected.map((t) => t.netBps)) });
      yearlyRows.push({
        cell: cell.id,
        year,
        n: selected.length,
        mean_net_bps: mean(selected.map((t) => t.netBps)),
        mean_gross_bps: mean(selected.map((t) => t.grossBps)),
        portfolio_return: portfolio.totalReturn,
        portfolio_max_drawdown: portfolio.maxDrawdown,
      });
    }
    outcomes.push({ cell, trades, is, oos, yearly });
    cellRows.push({
      cell: cell.id,
      family: cell.spec.family,
      k: cell.spec.k,
      window_h: cell.spec.windowHours,
      hold_h: cell.hold,
      stop: cell.stop,
      ...statsRow('is', is),
      ...statsRow('oos', oos),
    });
  }
  writeOutput(outDir, 'cells.csv', toCsv(cellRows));
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));
  log('cells written');

  // ---------------------------------------------------------------- controls
  interface ControlSummary {
    readonly randomTime: { is: number[]; oos: number[] };
    readonly randomSide: { is: number[]; oos: number[] };
    readonly momentum: { is: number; oos: number; oosLow: number; oosHigh: number };
  }
  const controlRows: Row[] = [];
  const controls = new Map<string, ControlSummary>();
  const meanIn = (trades: readonly SimulatedTrade[], period: readonly [string, string]) =>
    mean(periodTrades(trades, period).map((t) => t.netBps));
  for (const outcome of outcomes) {
    const { cell, trades } = outcome;
    const minIndex: Record<string, number> = {};
    for (const symbol of U12) {
      let start = series[symbol].firstIndex + VOL_LOOKBACK_HOURS + cell.spec.windowHours;
      if (cell.spec.family === 'E2' && oi[symbol].timeMs.length > 0) {
        start = Math.max(start, Math.ceil((oi[symbol].timeMs[0] - panel.openTimeMs[0]) / HOUR_MS));
      }
      minIndex[symbol] = start;
    }
    const refs = trades.map((t) => ({ symbol: t.symbol, decisionIndex: t.decisionIndex }));
    const sigmaOf = trades.map((t) => vol[t.symbol][t.decisionIndex - cell.spec.windowHours]);
    const summary: ControlSummary = {
      randomTime: { is: [], oos: [] },
      randomSide: { is: [], oos: [] },
      momentum: { is: Number.NaN, oos: Number.NaN, oosLow: Number.NaN, oosHigh: Number.NaN },
    };
    for (let seed = 1; seed <= seeds; seed += 1) {
      const indexes = randomTimeIndexes(refs, series, minIndex, maxHold, seed);
      const randomTrades: SimulatedTrade[] = [];
      indexes.forEach((index, i) => {
        if (index < 0) return;
        const sigma = vol[trades[i].symbol][index - cell.spec.windowHours];
        const t = tradeFor(
          context,
          { symbol: trades[i].symbol, index, side: trades[i].side, sigma },
          cell,
          BASE_COSTS,
        );
        if (t) randomTrades.push(t);
      });
      const random = seededRandom(1_000_003 * seed + 17);
      const sideTrades: SimulatedTrade[] = [];
      trades.forEach((trade, i) => {
        const side: 1 | -1 = random() < 0.5 ? 1 : -1;
        const t = tradeFor(
          context,
          { symbol: trade.symbol, index: trade.decisionIndex, side, sigma: sigmaOf[i] },
          cell,
          BASE_COSTS,
        );
        if (t) sideTrades.push(t);
      });
      const row = {
        rt_is: meanIn(randomTrades, IS),
        rt_oos: meanIn(randomTrades, OOS),
        rs_is: meanIn(sideTrades, IS),
        rs_oos: meanIn(sideTrades, OOS),
      };
      summary.randomTime.is.push(row.rt_is);
      summary.randomTime.oos.push(row.rt_oos);
      summary.randomSide.is.push(row.rs_is);
      summary.randomSide.oos.push(row.rs_oos);
      controlRows.push({ cell: cell.id, seed, ...row });
    }
    const momentumTrades = trades
      .map((trade, i) =>
        tradeFor(
          context,
          {
            symbol: trade.symbol,
            index: trade.decisionIndex,
            side: trade.side === 1 ? -1 : 1,
            sigma: sigmaOf[i],
          },
          cell,
          BASE_COSTS,
        ),
      )
      .filter((t): t is SimulatedTrade => t !== undefined);
    const momentumCi = tradeCi(periodTrades(momentumTrades, OOS), (t) => t.netBps);
    summary.momentum.is = meanIn(momentumTrades, IS);
    summary.momentum.oos = momentumCi.estimate;
    summary.momentum.oosLow = momentumCi.low;
    summary.momentum.oosHigh = momentumCi.high;
    controls.set(cell.id, summary);
  }
  writeOutput(outDir, 'controls.csv', toCsv(controlRows));
  log('controls written');

  // ---------------------------------------------------------------- sensitivity
  const sensitivityRows: Row[] = [];
  for (const outcome of outcomes) {
    const row: Record<string, string | number | boolean | undefined> = { cell: outcome.cell.id };
    for (const scenario of SCENARIOS) {
      const selected = periodTrades(outcome.trades, OOS);
      const nets = selected.map(
        (t) =>
          t.grossBps -
          2 * scenario.costs.feeBps -
          2 * scenario.costs.slippageBps -
          scenario.costs.fundingMultiplier * t.fundingBps,
      );
      row[`oos_mean_${scenario.id}_bps`] = mean(nets);
    }
    const oosTrades = periodTrades(outcome.trades, OOS);
    for (const [label, symbols] of [
      ['btc_eth', ['BTCUSDT', 'ETHUSDT']],
      ['alts', U12.filter((s) => s !== 'BTCUSDT' && s !== 'ETHUSDT')],
    ] as const) {
      const subset = oosTrades.filter((t) => (symbols as readonly string[]).includes(t.symbol));
      row[`oos_n_${label}`] = subset.length;
      row[`oos_mean_net_${label}_bps`] = mean(subset.map((t) => t.netBps));
    }
    const longs = oosTrades.filter((t) => t.side === 1);
    const shorts = oosTrades.filter((t) => t.side === -1);
    row.oos_n_long = longs.length;
    row.oos_mean_net_long_bps = mean(longs.map((t) => t.netBps));
    row.oos_n_short = shorts.length;
    row.oos_mean_net_short_bps = mean(shorts.map((t) => t.netBps));
    sensitivityRows.push(row);
  }
  writeOutput(outDir, 'sensitivity.csv', toCsv(sensitivityRows));

  const symbolRows: Row[] = [];
  for (const id of PRIMARIES) {
    const outcome = outcomes.find((o) => o.cell.id === id)!;
    for (const symbol of U12) {
      const selected = periodTrades(outcome.trades, OOS).filter((t) => t.symbol === symbol);
      const isSel = periodTrades(outcome.trades, IS).filter((t) => t.symbol === symbol);
      symbolRows.push({
        cell: id,
        symbol,
        is_n: isSel.length,
        is_mean_net_bps: mean(isSel.map((t) => t.netBps)),
        oos_n: selected.length,
        oos_mean_net_bps: mean(selected.map((t) => t.netBps)),
      });
    }
  }
  writeOutput(outDir, 'symbols.csv', toCsv(symbolRows));

  // ---------------------------------------------------------------- correlations
  log('running frozen candidates for correlations');
  const daily = panelAt(data, U12, DAY_MS);
  const runDaily = (strategy: Strategy, sizing: Partial<SizingConfig>) =>
    runBacktest({
      panel: daily,
      funding: data.funding,
      strategy,
      costs: { takerFeeBps: 5, slippageBps: 3, slippageVolCoef: 0, fundingMultiplier: 1 },
      sizing,
    });
  const ensDaily = dailyReturnMap(
    runDaily(trendStrategy('ens-1d-LS', ENS_RULES, false), TREND_SIZING),
  );
  const xsDaily = dailyReturnMap(
    runDaily(
      xsCarryStrategy('xs-7d-r1d', { lookbackDays: 7, grossWeight: 1, fraction: 1 / 3 }),
      FIXED_SIZING,
    ),
  );
  const btcDaily = new Map<string, number>();
  for (let i = 1; i < daily.openTimeMs.length; i += 1) {
    btcDaily.set(
      dayOfMs(daily.openTimeMs[i]),
      daily.series.BTCUSDT.close[i] / daily.series.BTCUSDT.close[i - 1] - 1,
    );
  }
  const correlationRows: Row[] = [];
  const correlations = new Map<string, { ens: number; xs: number; btc: number }>();
  const aligned = (s: PeriodStats, map: Map<string, number>) => {
    const a: number[] = [];
    const b: number[] = [];
    s.days.forEach((day, i) => {
      const y = map.get(day);
      if (y !== undefined && Number.isFinite(y)) {
        a.push(s.dailyReturns[i]);
        b.push(y);
      }
    });
    return correlation(a, b);
  };
  for (const outcome of outcomes) {
    const record = {
      ens: aligned(outcome.oos, ensDaily),
      xs: aligned(outcome.oos, xsDaily),
      btc: aligned(outcome.oos, btcDaily),
    };
    correlations.set(outcome.cell.id, record);
    correlationRows.push({
      cell: outcome.cell.id,
      oos_corr_ens_1d_ls: record.ens,
      oos_corr_xs_7d_r1d: record.xs,
      oos_corr_btc: record.btc,
      is_corr_ens_1d_ls: aligned(outcome.is, ensDaily),
      is_corr_xs_7d_r1d: aligned(outcome.is, xsDaily),
    });
  }
  writeOutput(outDir, 'correlations.csv', toCsv(correlationRows));
  const btcOosReturns = [...btcDaily.entries()]
    .filter(([day]) => inPeriod(day, OOS))
    .map(([, r]) => r);
  const btcOos = {
    total: btcOosReturns.reduce((acc, r) => acc * (1 + r), 1) - 1,
    sharpe: annualizedSharpe(btcOosReturns),
  };

  // ---------------------------------------------------------------- criteria
  const perDaySharpes = outcomes
    .map((o) => o.oos.sharpe / Math.sqrt(365))
    .filter((x) => Number.isFinite(x));
  const sharpeMean = mean(perDaySharpes);
  const sharpeVariance =
    perDaySharpes.reduce((acc, x) => acc + (x - sharpeMean) ** 2, 0) /
    Math.max(1, perDaySharpes.length - 1);
  const sr0 = expectedMaxSharpe(cells.length, sharpeVariance);
  const criteriaRows: Row[] = [];
  const criteria = new Map<string, Record<string, number | boolean>>();
  for (const outcome of outcomes) {
    const { cell, oos, is } = outcome;
    const control = controls.get(cell.id)!;
    const oosTrades = periodTrades(outcome.trades, OOS);
    const primary = PRIMARIES.includes(cell.id);
    const c1Ci = tradeCi(oosTrades, (t) => t.netBps, primary ? PRIMARY_CONFIDENCE : 0.95);
    const bonferroni = tradeCi(oosTrades, (t) => t.netBps, bonferroniConfidence);
    const rtP95 = quantile(control.randomTime.oos.filter(Number.isFinite), 0.95);
    const positiveYears = OOS_YEARS.filter((y) => (outcome.yearly.get(y)?.meanNet ?? 0) > 0).length;
    const record = {
      C1: c1Ci.low > 0,
      c1_low_bps: c1Ci.low,
      C2: oos.meanNet >= rtP95,
      random_time_p95_bps: rtP95,
      random_time_rank: percentileRank(oos.meanNet, control.randomTime.oos),
      random_side_rank: percentileRank(oos.meanNet, control.randomSide.oos),
      momentum_oos_bps: control.momentum.oos,
      C3: oos.maxDrawdown < 0.35,
      C4: Number.isFinite(oos.costShare) && oos.costShare < 0.3,
      C5: positiveYears >= 2 && is.meanNet > 0,
      positive_oos_years: positiveYears,
      C6: oos.n >= MIN_OOS_TRADES,
      C1_bonferroni: bonferroni.low > 0,
      bonferroni_low_bps: bonferroni.low,
      dsr: probabilisticSharpe(oos.dailyReturns, sr0),
    };
    const all = record.C1 && record.C2 && record.C3 && record.C4 && record.C5 && record.C6;
    const grid =
      record.C1_bonferroni &&
      record.C2 &&
      record.C3 &&
      record.C4 &&
      record.C5 &&
      record.C6 &&
      record.dsr >= 0.95;
    criteria.set(cell.id, { ...record, all, grid });
    criteriaRows.push({ cell: cell.id, primary, ...record, all_C1_C6: all, grid_HG: grid });
  }
  writeOutput(outDir, 'criteria.csv', toCsv(criteriaRows));

  for (const id of PRIMARIES) {
    const outcome = outcomes.find((o) => o.cell.id === id)!;
    writeOutput(
      outDir,
      `trades-${id}.csv`,
      toCsv(
        outcome.trades.map((t) => ({
          symbol: t.symbol,
          side: t.side,
          entry: new Date(t.entryTimeMs).toISOString(),
          exit: new Date(t.exitTimeMs).toISOString(),
          gross_bps: t.grossBps,
          fees_bps: t.feesBps,
          slippage_bps: t.slippageBps,
          funding_paid_bps: t.fundingBps,
          net_bps: t.netBps,
          stopped: t.stopped,
        })),
      ),
    );
    const portfolio = dailyPortfolioReturns(
      outcome.trades,
      series,
      data.funding,
      WEIGHT,
      BASE_COSTS,
      DATA_FROM,
      DATA_TO,
    );
    let equity = 1;
    writeOutput(
      outDir,
      `equity-${id}.csv`,
      toCsv(
        portfolio.days.map((day, i) => {
          equity *= 1 + portfolio.returns[i];
          return { day, return: portfolio.returns[i], equity };
        }),
      ),
    );
  }

  // ---------------------------------------------------------------- summary
  const median = (values: number[]) => quantile(values.filter(Number.isFinite), 0.5);
  const familyMedian = (family: string, stop: boolean) =>
    median(
      outcomes
        .filter((o) => o.cell.spec.family === family && o.cell.stop === stop)
        .map((o) => o.oos.meanNet),
    );
  const lines: string[] = [];
  lines.push('# Reversal study v1 — summary', '');
  lines.push(
    `Cells: ${cells.length} (${specs.length} event specs × ${HOLDS.length} holds × stop on/off). ` +
      `Seeds: ${seeds}. Costs: taker ${BASE_COSTS.feeBps} + slippage ${BASE_COSTS.slippageBps} bps/side + funding. ` +
      `Weight per trade ${num(WEIGHT, 4)} of equity. Bonferroni confidence ${num(bonferroniConfidence, 5)}; ` +
      `deflated-Sharpe benchmark (per day) ${num(sr0, 4)}.`,
    '',
  );
  lines.push('## Event counts', '');
  lines.push(
    markdownTable(
      ['spec', 'total', 'IS', 'OOS', 'long/short', 'mean |z|', 'shock bps (fade-signed)'],
      countRows.map((r) => [
        String(r.spec),
        String(r.total),
        String(r.is),
        String(r.oos),
        `${String(r.long)}/${String(r.short)}`,
        num(Number(r.mean_abs_z)),
        num(Number(r.mean_fade_signed_shock_bps), 0),
      ]),
    ),
    '',
  );
  lines.push('## Event study (mean fade-signed gross path, bps, 95% CI)', '');
  for (const label of ['IS', 'OOS']) {
    lines.push(`### ${label}`, '');
    lines.push(
      markdownTable(
        ['spec', ...PATH_CI_HOURS.map((h) => `+${h}h`)],
        specs.map((spec) => [
          spec.id,
          ...PATH_CI_HOURS.map((h) => {
            const r = studyRows.find(
              (x) => x.spec === spec.id && x.period === label && x.hour === h,
            )!;
            return `${num(Number(r.mean_fade_bps), 1)} [${num(Number(r.ci_low), 1)}, ${num(Number(r.ci_high), 1)}]`;
          }),
        ]),
      ),
      '',
    );
  }
  lines.push('## Cells (OOS, base costs)', '');
  lines.push(
    markdownTable(
      [
        'cell',
        'n IS',
        'IS net',
        'n OOS',
        'OOS net bps [95% CI]',
        'OOS gross',
        'cost share',
        'ret',
        'Sharpe',
        'maxDD',
        'RT rank',
        'mom',
        'C1–C6',
      ],
      outcomes.map((o) => {
        const c = criteria.get(o.cell.id)!;
        const ctl = controls.get(o.cell.id)!;
        return [
          o.cell.id,
          String(o.is.n),
          num(o.is.meanNet, 1),
          String(o.oos.n),
          `${num(o.oos.meanNet, 1)} [${num(o.oos.netLow, 1)}, ${num(o.oos.netHigh, 1)}]`,
          num(o.oos.meanGross, 1),
          pct(o.oos.costShare),
          pct(o.oos.totalReturn),
          num(o.oos.sharpe),
          pct(o.oos.maxDrawdown),
          num(Number(c.random_time_rank), 3),
          num(ctl.momentum.oos, 1),
          ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'].map((k) => (c[k] ? '✓' : '✗')).join(''),
        ];
      }),
    ),
    '',
  );
  lines.push('## Primaries', '');
  for (const id of PRIMARIES) {
    const o = outcomes.find((x) => x.cell.id === id)!;
    const c = criteria.get(id)!;
    const ctl = controls.get(id)!;
    const corr = correlations.get(id)!;
    lines.push(
      `- **${id}**: OOS n=${o.oos.n}, net ${num(o.oos.meanNet, 1)} bps (95% [${num(o.oos.netLow, 1)}, ${num(o.oos.netHigh, 1)}]; ` +
        `97.5% low ${num(Number(c.c1_low_bps), 1)}), gross ${num(o.oos.meanGross, 1)} [${num(o.oos.grossLow, 1)}, ${num(o.oos.grossHigh, 1)}], ` +
        `IS net ${num(o.is.meanNet, 1)} (n=${o.is.n}); random-time p95 ${num(Number(c.random_time_p95_bps), 1)} ` +
        `(rank ${num(Number(c.random_time_rank), 3)}), random-side rank ${num(Number(c.random_side_rank), 3)}, ` +
        `momentum ${num(ctl.momentum.oos, 1)} [${num(ctl.momentum.oosLow, 1)}, ${num(ctl.momentum.oosHigh, 1)}]; ` +
        `portfolio ${pct(o.oos.totalReturn)}, Sharpe ${num(o.oos.sharpe)}, maxDD ${pct(o.oos.maxDrawdown)}, ` +
        `cost share ${pct(o.oos.costShare)}, DSR ${num(Number(c.dsr), 3)}; corr ens ${num(corr.ens)}, xs ${num(corr.xs)}, BTC ${num(corr.btc)}. ` +
        `Criteria: ${['C1', 'C2', 'C3', 'C4', 'C5', 'C6'].map((k) => `${k}=${c[k] ? 'yes' : 'no'}`).join(', ')}.`,
    );
  }
  lines.push('');
  const best = [...outcomes].sort((a, b) => b.oos.meanNet - a.oos.meanNet)[0];
  lines.push(
    `Best OOS cell: ${best.cell.id} (${num(best.oos.meanNet, 1)} bps [${num(best.oos.netLow, 1)}, ${num(best.oos.netHigh, 1)}], n=${best.oos.n}). ` +
      `Median OOS net across all ${cells.length} cells: ${num(median(outcomes.map((o) => o.oos.meanNet)), 1)} bps; ` +
      `family medians (no stop): E1 ${num(familyMedian('E1', false), 1)}, E2 ${num(familyMedian('E2', false), 1)}, E3 ${num(familyMedian('E3', false), 1)}. ` +
      `Cells meeting C1–C6: ${
        outcomes
          .filter((o) => criteria.get(o.cell.id)!.all)
          .map((o) => o.cell.id)
          .join(', ') || 'none'
      }. ` +
      `Cells meeting HG: ${
        outcomes
          .filter((o) => criteria.get(o.cell.id)!.grid)
          .map((o) => o.cell.id)
          .join(', ') || 'none'
      }. ` +
      `BTC buy & hold OOS: ${pct(btcOos.total)}, Sharpe ${num(btcOos.sharpe)}.`,
    '',
  );
  writeOutput(outDir, 'summary.md', lines.join('\n'));
  log(`done → ${outDir}`);
  return 0;
}

function countBy(values: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const value of values) map.set(value, (map.get(value) ?? 0) + 1);
  return map;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
    process.exitCode = 2;
  },
);
