/**
 * research:backtest:candle-run-study — runs the pre-registered candle-run continuation
 * study H8 v1 (docs/research/reports/2026-12-candle-run-h8-v1.md): the first bot's
 * "stacking" rules (commit 3a6dbc3) as an event study (H8a) and as a strategy (H8b), with
 * matched random times, inverted and no-filter controls, cost sensitivity, the Aug–Sep
 * 2025 window and the ruin Monte Carlo of the original 100x / 85% setup. Offline.
 */
import {
  DEFAULT_CACHE_DIR,
  type Kline,
  loadFundingRates,
  loadKlinesMonth,
  monthRange,
} from '../data/binance-public';
import {
  type BlockedValue,
  blockBootstrapCi,
  expectedMaxSharpe,
  mean,
  median,
  probabilisticSharpe,
  quantile,
  seededRandom,
  utcDay,
} from '../lib/stats';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import {
  BASE_COSTS,
  type BarSeries,
  type CostScenario,
  DayAggregate,
  type Direction,
  EXITS_CONSERVATIVE,
  EXITS_ORIGINAL,
  type ExitParams,
  type FilterMode,
  type FundingIndex,
  type Indicators,
  type SimTrade,
  barSeries,
  color,
  dayBootstrapCi,
  detectFirstTriggers,
  drawMatched,
  fundingIndex,
  fundingPaidBps,
  indicators,
  matchPools,
  measureEvent,
  netBps,
  originalSetupMultiplier,
  originalSignal,
  riskNotional,
  ruinMonteCarlo,
  runStrategy,
  simulateChain,
} from './candleRun';
import { percentileRank } from './controls';
import { annualizedSharpe, drawdownStats } from './metrics';
import { type Row, markdownTable, num, pct, toCsv, writeOutput } from './report';

const HELP = `
Usage: npm run research:backtest:candle-run-study -- [options]

Runs the pre-registered candle-run continuation study H8 v1: the first bot's stacking
rules (git commit 3a6dbc3: 3 same-colour 5m candles with rising volume >= 1.1x average,
body/wick, EMA7/25/99 trend, extension and ATR filters; TP +1.1%, SL -0.6%, break-even
and giveback belt, cut rules, re-entry after TP) on 12 USD-M perpetuals (5m bars).
H8a: continuation probabilities and forward returns after k in {2,3} candle runs vs
unconditional base rates and matched random times (same symbol, UTC hour, year).
H8b: 4 strategy cells (k in {2,3} x exits original/conservative) IS/OOS with random-time
(200 seeds), inverted and no-filter controls, yearly tables, cost sensitivity, risk-based
portfolio (1% risk, 5x cap), the Aug-Sep 2025 window, the deflated Sharpe, criteria and the
ruin Monte Carlo of the original 100x / 85% setup. Offline: reads cached public data only.

Download first:
  S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
  npm run research:data:download -- --kind klines --interval 5m --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30

Options:
  --cache-dir <dir>     public data cache (default research/data/cache/binance-public)
  --out-dir <dir>       outputs (default research/data/cache/reports/candle-run-h8-v1)
  --symbols <list>      symbols (default the 12 above)
  --seeds <n>           random-time seeds per cell (default 200, pre-registered)
  --paths <n>           ruin Monte Carlo paths (default 10000, pre-registered)
  --help                show this help

Outputs: coverage.csv, events.csv, cells.csv, controls.csv, yearly.csv, window.csv,
sensitivity.csv, exits.csv, portfolio.csv, criteria.csv, ruin.csv, trades-k3-O.csv,
summary.md.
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
type Period = readonly [from: string, to: string];
const IS: Period = ['2020-01-01', '2023-12-31'];
const OOS: Period = ['2024-01-01', '2026-11-30'];
const WINDOW: Period = ['2025-08-01', '2025-09-30'];
const PERIODS: readonly { id: string; range: Period }[] = [
  { id: 'IS', range: IS },
  { id: 'OOS', range: OOS },
  { id: 'AUG-SEP-2025', range: WINDOW },
];
const YEARS = ['2020', '2021', '2022', '2023', '2024', '2025', '2026'];
const OOS_YEARS = ['2024', '2025', '2026'];
const ITERATIONS = 2000;
const MATCHED_PER_EVENT = 20;
const MIN_OOS_TRADES = 100;
const PRIMARY = 'k3-O';
const RISK = 0.01;
const MAX_GROSS = 5;
const ORIGINAL_EXPOSURE = 85;

const SCENARIOS: readonly CostScenario[] = [
  BASE_COSTS,
  { id: 'slip3', roundTripBps: 5 + 5 + 3 + 3, fundingMultiplier: 1 },
  { id: 'fee2x', roundTripBps: 10 + 10 + 2 + 2, fundingMultiplier: 1 },
  { id: 'maker-entry', roundTripBps: 2 + 5 + 0 + 2, fundingMultiplier: 1 },
  { id: 'gross', roundTripBps: 0, fundingMultiplier: 0 },
];

interface Cell {
  readonly id: string;
  readonly k: number;
  readonly exits: ExitParams;
}
const CELLS: readonly Cell[] = [
  { id: 'k3-O', k: 3, exits: EXITS_ORIGINAL },
  { id: 'k2-O', k: 2, exits: EXITS_ORIGINAL },
  { id: 'k3-C', k: 3, exits: EXITS_CONSERVATIVE },
  { id: 'k2-C', k: 2, exits: EXITS_CONSERVATIVE },
];

interface EventDef {
  readonly id: string;
  readonly k: number;
  readonly mode: FilterMode;
}
const EVENT_DEFS: readonly EventDef[] = [
  { id: 'k2-F', k: 2, mode: 'full' },
  { id: 'k3-F', k: 3, mode: 'full' },
  { id: 'k2-R', k: 2, mode: 'raw' },
  { id: 'k3-R', k: 3, mode: 'raw' },
];
/** c1, c1∧c2, c1∧c2∧c3, fwd h=1..5. */
const METRICS = ['c1', 'c12', 'c123', 'fwd1', 'fwd2', 'fwd3', 'fwd4', 'fwd5'] as const;

interface TradeRecord {
  readonly cell: string;
  readonly symbol: string;
  readonly dir: Direction;
  readonly entryMs: number;
  readonly exitMs: number;
  readonly day: string;
  readonly exitDay: string;
  readonly grossBps: number;
  readonly fundingBps: number;
  readonly reason: string;
  readonly chainPosition: number;
}

const inRange = (day: string, [from, to]: Period): boolean => day >= from && day <= to;

function metricAggs(): DayAggregate[] {
  return METRICS.map(() => new DayAggregate());
}

function addMeasure(aggs: DayAggregate[], series: BarSeries, i: number, dir: Direction): void {
  const m = measureEvent(series, i, dir);
  const day = utcDay(m.timeMs + 5 * 60_000);
  aggs[0].add(day, m.cont[0] ? 1 : 0);
  aggs[1].add(day, m.cont[1] ? 1 : 0);
  aggs[2].add(day, m.cont[2] ? 1 : 0);
  for (let h = 0; h < 5; h += 1) aggs[3 + h].add(day, m.forwardBps[h]);
}

function toRecord(
  cell: string,
  symbol: string,
  trade: SimTrade,
  funding: FundingIndex,
): TradeRecord {
  return {
    cell,
    symbol,
    dir: trade.dir,
    entryMs: trade.entryTimeMs,
    exitMs: trade.exitTimeMs,
    day: utcDay(trade.entryTimeMs),
    exitDay: utcDay(trade.exitTimeMs),
    grossBps: trade.grossBps,
    fundingBps: fundingPaidBps(funding, trade.dir, trade.entryTimeMs, trade.exitTimeMs),
    reason: trade.reason,
    chainPosition: trade.chainPosition,
  };
}

interface ControlAggs {
  inverted: DayAggregate;
  noFilter: DayAggregate;
  /** randomTime[seed] → per-day net sums. */
  randomTime: DayAggregate[];
}

function loadSymbol(cacheDir: string, symbol: string): { series: BarSeries; months: number } {
  const klines: Kline[] = [];
  let months = 0;
  for (const month of monthRange(DATA_FROM, DATA_TO)) {
    const rows = loadKlinesMonth(cacheDir, symbol, month, '5m');
    if (rows && rows.length > 0) {
      months += 1;
      for (const row of rows) klines.push(row);
    }
  }
  return { series: barSeries(symbol, klines), months };
}

function tradeCi(trades: readonly TradeRecord[], costs: CostScenario, confidence = 0.95) {
  const values: BlockedValue[] = trades.map((t) => ({
    block: t.day,
    value: netBps(t.grossBps, t.fundingBps, costs),
  }));
  return blockBootstrapCi(values, { iterations: ITERATIONS, seed: 1, confidence });
}

function allDays([from, to]: Period): string[] {
  const out: string[] = [];
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += 86_400_000
  ) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

interface Portfolio {
  readonly accepted: number;
  readonly skipped: number;
  readonly total: number;
  readonly maxDrawdown: number;
  readonly sharpe: number;
  readonly dailyReturns: number[];
}

/** Risk-based portfolio: fixed risk per trade at the initial stop, gross exposure cap. */
function portfolio(trades: readonly TradeRecord[], period: Period, risk: number): Portfolio {
  const weight = riskNotional(risk, EXITS_ORIGINAL.stopLoss, BASE_COSTS.roundTripBps);
  const sorted = trades.filter((t) => inRange(t.day, period)).sort((a, b) => a.entryMs - b.entryMs);
  const open: number[] = [];
  const pnlByDay = new Map<string, number>();
  let accepted = 0;
  let skipped = 0;
  for (const t of sorted) {
    for (let i = open.length - 1; i >= 0; i -= 1) if (open[i] <= t.entryMs) open.splice(i, 1);
    if ((open.length + 1) * weight > MAX_GROSS + 1e-9) {
      skipped += 1;
      continue;
    }
    open.push(t.exitMs);
    accepted += 1;
    const r = (weight * netBps(t.grossBps, t.fundingBps, BASE_COSTS)) / 10_000;
    pnlByDay.set(t.exitDay, (pnlByDay.get(t.exitDay) ?? 0) + r);
  }
  const days = allDays(period);
  const dailyReturns = days.map((d) => Math.max(-1, pnlByDay.get(d) ?? 0));
  const equity: number[] = [];
  let e = 1;
  for (const r of dailyReturns) {
    e *= 1 + r;
    equity.push(e);
  }
  return {
    accepted,
    skipped,
    total: e - 1,
    maxDrawdown: drawdownStats(days, equity).maxDrawdown,
    sharpe: annualizedSharpe(dailyReturns),
    dailyReturns,
  };
}

function costShare(trades: readonly TradeRecord[]): number {
  const costs = trades.length * BASE_COSTS.roundTripBps;
  const before = trades.reduce((acc, t) => acc + t.grossBps - t.fundingBps, 0);
  return before > 0 ? costs / before : Number.NaN;
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir = optionValue(argv, '--out-dir') ?? 'research/data/cache/reports/candle-run-h8-v1';
  const symbols = (optionValue(argv, '--symbols') ?? U12.join(',')).split(',');
  const seeds = Number(optionValue(argv, '--seeds') ?? 200);
  const paths = Number(optionValue(argv, '--paths') ?? 10_000);

  const coverage: Row[] = [];
  const events = new Map<string, DayAggregate[]>();
  const matched = new Map<string, DayAggregate[]>();
  for (const def of EVENT_DEFS) {
    events.set(def.id, metricAggs());
    matched.set(def.id, metricAggs());
  }
  const baseGreen = new DayAggregate();
  const baseRet = new DayAggregate();
  const trades: TradeRecord[] = [];
  const controls = new Map<string, ControlAggs>();
  for (const cell of CELLS) {
    controls.set(cell.id, {
      inverted: new DayAggregate(),
      noFilter: new DayAggregate(),
      randomTime: Array.from({ length: seeds }, () => new DayAggregate()),
    });
  }

  for (const [symbolIndex, symbol] of symbols.entries()) {
    const { series, months } = loadSymbol(cacheDir, symbol);
    const n = series.close.length;
    if (n < 1000) {
      process.stderr.write(`skip ${symbol}: ${n} bars\n`);
      continue;
    }
    const ind: Indicators = indicators(series);
    const funding = fundingIndex(
      loadFundingRates(cacheDir, symbol, monthRange(DATA_FROM, DATA_TO)),
    );
    const pools = matchPools(series, ind);
    let gaps = 0;
    for (let i = 1; i < n; i += 1)
      if (series.openTimeMs[i] - series.openTimeMs[i - 1] !== 300_000) gaps += 1;
    coverage.push({
      symbol,
      months,
      bars: n,
      first: new Date(series.openTimeMs[0]).toISOString(),
      last: new Date(series.openTimeMs[n - 1]).toISOString(),
      gaps,
      zero_volume_bars: series.volume.filter((v) => !(v > 0)).length,
      funding_events: funding.times.length,
    });

    // ---------------------------------------------------------- H8a
    for (let i = 0; i < n; i += 1) {
      if (ind.clean[i] < 1) continue;
      const day = utcDay(series.openTimeMs[i]);
      baseGreen.add(day, color(series, i) === 1 ? 1 : 0);
      baseRet.add(day, ((series.close[i] - series.open[i]) / series.open[i]) * 10_000);
    }
    for (const [defIndex, def] of EVENT_DEFS.entries()) {
      const random = seededRandom(1 + 1000 * symbolIndex + defIndex);
      const eventAggs = events.get(def.id)!;
      const matchedAggs = matched.get(def.id)!;
      for (const { index, dir } of detectFirstTriggers(series, ind, def.k, def.mode)) {
        addMeasure(eventAggs, series, index, dir);
        for (let r = 0; r < MATCHED_PER_EVENT; r += 1) {
          const j = drawMatched(pools, series.openTimeMs[index], random);
          if (j !== undefined) addMeasure(matchedAggs, series, j, dir);
        }
      }
    }

    // ---------------------------------------------------------- H8b
    for (const [cellIndex, cell] of CELLS.entries()) {
      const signal = originalSignal(series, ind, cell.k, 'full');
      const real = runStrategy(series, ind, signal, cell.exits);
      for (const t of real) trades.push(toRecord(cell.id, symbol, t, funding));
      const control = controls.get(cell.id)!;
      const addControl = (agg: DayAggregate, t: SimTrade): void => {
        const fundingBps = fundingPaidBps(funding, t.dir, t.entryTimeMs, t.exitTimeMs);
        agg.add(utcDay(t.entryTimeMs), netBps(t.grossBps, fundingBps, BASE_COSTS));
      };
      const inverted = runStrategy(series, ind, (i) => -signal(i) as Direction | 0, cell.exits);
      for (const t of inverted) addControl(control.inverted, t);
      const raw = originalSignal(series, ind, cell.k, 'raw');
      for (const t of runStrategy(series, ind, raw, cell.exits)) addControl(control.noFilter, t);
      const starts = real.filter((t) => t.chainPosition === 0);
      for (let seed = 0; seed < seeds; seed += 1) {
        const random = seededRandom(1 + seed + 7919 * (symbolIndex + 1) + 104_729 * cellIndex);
        for (const start of starts) {
          const decision = start.entryIndex - 1;
          const j = drawMatched(pools, series.openTimeMs[decision], random);
          if (j === undefined) continue;
          for (const t of simulateChain(series, ind, j + 1, start.dir, cell.exits)) {
            addControl(control.randomTime[seed], t);
          }
        }
      }
    }
    process.stderr.write(
      `${symbol}: ${n} bars, ${trades.filter((t) => t.symbol === symbol && t.cell === PRIMARY).length} ${PRIMARY} trades\n`,
    );
  }
  writeOutput(outDir, 'coverage.csv', toCsv(coverage));

  // ---------------------------------------------------------------- H8a tables
  const eventRows: Row[] = [];
  const eventLookup = new Map<string, Record<string, number>>();
  const ciRandom = (): (() => number) => seededRandom(1);
  for (const def of EVENT_DEFS) {
    for (const period of PERIODS) {
      const [from, to] = period.range;
      const ev = events.get(def.id)!.map((a) => a.slice(from, to));
      const mt = matched.get(def.id)!.map((a) => a.slice(from, to));
      const row: Record<string, number> = {};
      const confidence = period.id === 'OOS' ? 0.975 : 0.95;
      METRICS.forEach((metric, m) => {
        const ci = dayBootstrapCi(ev[m], ciRandom(), { iterations: ITERATIONS, confidence });
        const mm = dayBootstrapCi(mt[m], ciRandom(), { iterations: 0 });
        row[`${metric}`] = ci.mean;
        row[`${metric}_low`] = ci.low;
        row[`${metric}_high`] = ci.high;
        row[`${metric}_matched`] = mm.mean;
        if (metric === 'c1' || metric === 'fwd3' || metric === 'c123' || metric === 'fwd5') {
          const diff = dayBootstrapCi(ev[m], ciRandom(), {
            iterations: ITERATIONS,
            confidence,
            b: mt[m],
          });
          row[`${metric}_diff`] = diff.mean;
          row[`${metric}_diff_low`] = diff.low;
          row[`${metric}_diff_high`] = diff.high;
        }
        if (m === 0) row.n = ci.n;
      });
      const green = dayBootstrapCi(baseGreen.slice(from, to), ciRandom(), { iterations: 0 });
      const ret = dayBootstrapCi(baseRet.slice(from, to), ciRandom(), { iterations: 0 });
      row.base_p_green = green.mean;
      row.base_bar_bps = ret.mean;
      eventLookup.set(`${def.id}|${period.id}`, row);
      eventRows.push({ event: def.id, period: period.id, confidence, ...row });
    }
  }
  writeOutput(outDir, 'events.csv', toCsv(eventRows));

  // ---------------------------------------------------------------- H8b tables
  const cellTrades = (cell: string, period: Period, symbol?: string): TradeRecord[] =>
    trades.filter(
      (t) =>
        t.cell === cell && inRange(t.day, period) && (symbol === undefined || t.symbol === symbol),
    );
  const summarize = (list: readonly TradeRecord[], costs = BASE_COSTS, confidence = 0.95): Row => {
    const ci = tradeCi(list, costs, confidence);
    const nets = list.map((t) => netBps(t.grossBps, t.fundingBps, costs));
    return {
      n: list.length,
      gross_bps: mean(list.map((t) => t.grossBps)),
      funding_bps: mean(list.map((t) => t.fundingBps)),
      net_bps: ci.estimate,
      net_low: ci.low,
      net_high: ci.high,
      win_rate: list.length ? nets.filter((x) => x > 0).length / list.length : Number.NaN,
      cost_share: costShare(list),
      median_minutes: list.length
        ? median(list.map((t) => (t.exitMs - t.entryMs) / 60_000))
        : Number.NaN,
      reentries: list.filter((t) => t.chainPosition > 0).length,
    };
  };
  const cellRows: Row[] = [];
  const cellStats = new Map<string, Row>();
  const portfolios = new Map<string, Portfolio>();
  const portfolioRows: Row[] = [];
  for (const cell of CELLS) {
    for (const period of PERIODS) {
      const stats = summarize(cellTrades(cell.id, period.range));
      cellStats.set(`${cell.id}|${period.id}`, stats);
      cellRows.push({ cell: cell.id, period: period.id, ...stats });
      for (const risk of [RISK, 0.005]) {
        const p = portfolio(
          trades.filter((t) => t.cell === cell.id),
          period.range,
          risk,
        );
        if (risk === RISK) portfolios.set(`${cell.id}|${period.id}`, p);
        portfolioRows.push({
          cell: cell.id,
          period: period.id,
          risk,
          accepted: p.accepted,
          skipped_by_cap: p.skipped,
          total_return: p.total,
          max_drawdown: p.maxDrawdown,
          sharpe: p.sharpe,
        });
      }
    }
  }
  writeOutput(outDir, 'cells.csv', toCsv(cellRows));
  writeOutput(outDir, 'portfolio.csv', toCsv(portfolioRows));

  // controls
  const controlRows: Row[] = [];
  const controlStats = new Map<string, Record<string, number>>();
  for (const cell of CELLS) {
    const c = controls.get(cell.id)!;
    for (const period of PERIODS) {
      const [from, to] = period.range;
      const real = Number(cellStats.get(`${cell.id}|${period.id}`)!.net_bps);
      const rt = c.randomTime.map(
        (agg) => dayBootstrapCi(agg.slice(from, to), ciRandom(), { iterations: 0 }).mean,
      );
      const rtFinite = rt.filter(Number.isFinite);
      const inv = dayBootstrapCi(c.inverted.slice(from, to), ciRandom(), {
        iterations: ITERATIONS,
      });
      const nf = dayBootstrapCi(c.noFilter.slice(from, to), ciRandom(), { iterations: ITERATIONS });
      const record = {
        real_net_bps: real,
        random_time_mean: mean(rtFinite),
        random_time_p95: quantile(rtFinite, 0.95),
        random_time_rank: percentileRank(real, rtFinite),
        inverted_net_bps: inv.mean,
        inverted_low: inv.low,
        inverted_high: inv.high,
        inverted_n: inv.n,
        no_filter_net_bps: nf.mean,
        no_filter_low: nf.low,
        no_filter_high: nf.high,
        no_filter_n: nf.n,
      };
      controlStats.set(`${cell.id}|${period.id}`, record);
      controlRows.push({ cell: cell.id, period: period.id, ...record });
    }
  }
  writeOutput(outDir, 'controls.csv', toCsv(controlRows));

  // yearly, window, sensitivity, exits
  const yearlyRows: Row[] = [];
  const yearlyNet = new Map<string, number>();
  for (const cell of CELLS) {
    for (const year of YEARS) {
      const list = cellTrades(cell.id, [`${year}-01-01`, `${year}-12-31`]);
      const stats = summarize(list);
      yearlyNet.set(`${cell.id}|${year}`, Number(stats.net_bps));
      yearlyRows.push({ cell: cell.id, year, ...stats });
    }
  }
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));
  const windowRows: Row[] = [];
  for (const cell of CELLS) {
    windowRows.push({ cell: cell.id, symbols: 'U12', ...summarize(cellTrades(cell.id, WINDOW)) });
    windowRows.push({
      cell: cell.id,
      symbols: 'XRPUSDT',
      ...summarize(cellTrades(cell.id, WINDOW, 'XRPUSDT')),
    });
    windowRows.push({
      cell: cell.id,
      symbols: 'XRPUSDT-OOS',
      ...summarize(cellTrades(cell.id, OOS, 'XRPUSDT')),
    });
  }
  writeOutput(outDir, 'window.csv', toCsv(windowRows));
  const sensitivityRows: Row[] = [];
  for (const cell of CELLS) {
    for (const costs of SCENARIOS) {
      const s = summarize(cellTrades(cell.id, OOS), costs);
      sensitivityRows.push({
        cell: cell.id,
        scenario: costs.id,
        round_trip_bps: costs.roundTripBps,
        n: s.n,
        net_bps: s.net_bps,
        net_low: s.net_low,
        net_high: s.net_high,
      });
    }
  }
  writeOutput(outDir, 'sensitivity.csv', toCsv(sensitivityRows));
  const exitRows: Row[] = [];
  for (const cell of CELLS) {
    for (const period of [PERIODS[0], PERIODS[1]]) {
      const list = cellTrades(cell.id, period.range);
      for (const reason of ['tp', 'sl', 'guard', 'cut', 'gap', 'end']) {
        const sub = list.filter((t) => t.reason === reason);
        exitRows.push({
          cell: cell.id,
          period: period.id,
          reason,
          n: sub.length,
          share: list.length ? sub.length / list.length : Number.NaN,
          gross_bps: mean(sub.map((t) => t.grossBps)),
        });
      }
    }
  }
  writeOutput(outDir, 'exits.csv', toCsv(exitRows));

  // criteria
  const perDaySharpes = CELLS.map((cell) => {
    const r = portfolios.get(`${cell.id}|OOS`)!.dailyReturns;
    return annualizedSharpe(r) / Math.sqrt(365);
  }).filter(Number.isFinite);
  const sm = mean(perDaySharpes);
  const sharpeVariance =
    perDaySharpes.reduce((acc, x) => acc + (x - sm) ** 2, 0) /
    Math.max(1, perDaySharpes.length - 1);
  const sr0 = expectedMaxSharpe(CELLS.length, sharpeVariance);
  const criteriaRows: Row[] = [];
  const criteria = new Map<string, Record<string, number | boolean>>();
  for (const cell of CELLS) {
    const oosTrades = cellTrades(cell.id, OOS);
    const ci = tradeCi(oosTrades, BASE_COSTS);
    const bonf = tradeCi(oosTrades, BASE_COSTS, 1 - 0.05 / CELLS.length);
    const control = controlStats.get(`${cell.id}|OOS`)!;
    const stats = cellStats.get(`${cell.id}|OOS`)!;
    const isNet = Number(cellStats.get(`${cell.id}|IS`)!.net_bps);
    const p = portfolios.get(`${cell.id}|OOS`)!;
    const positiveYears = OOS_YEARS.filter(
      (y) => (yearlyNet.get(`${cell.id}|${y}`) ?? 0) > 0,
    ).length;
    const share = Number(stats.cost_share);
    const record = {
      C1: ci.low > 0,
      c1_low_bps: ci.low,
      C2: Number(stats.net_bps) >= control.random_time_p95,
      random_time_p95_bps: control.random_time_p95,
      random_time_rank: control.random_time_rank,
      C3: p.maxDrawdown < 0.35,
      max_drawdown: p.maxDrawdown,
      C4: Number.isFinite(share) && share < 0.3,
      cost_share: share,
      C5: positiveYears >= 2 && isNet > 0,
      positive_oos_years: positiveYears,
      is_net_bps: isNet,
      C6: oosTrades.length >= MIN_OOS_TRADES,
      oos_trades: oosTrades.length,
      C1_bonferroni: bonf.low > 0,
      bonferroni_low_bps: bonf.low,
      dsr: probabilisticSharpe(p.dailyReturns, sr0),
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
    criteriaRows.push({
      cell: cell.id,
      primary: cell.id === PRIMARY,
      ...record,
      all_C1_C6: all,
      grid_HG: grid,
    });
  }
  // H8a criteria per k (family F, OOS, 97.5 %)
  const h8a: Record<string, boolean> = {};
  for (const def of EVENT_DEFS.filter((d) => d.mode === 'full')) {
    const row = eventLookup.get(`${def.id}|OOS`)!;
    const a1 = row.fwd3_low > 0;
    const a2 = row.fwd3_diff_low > 0;
    const a3 = row.c1_diff_low > 0;
    h8a[def.id] = a1 && a2 && a3;
    criteriaRows.push({ cell: `H8a-${def.id}`, A1: a1, A2: a2, A3: a3, all_A1_A3: a1 && a2 && a3 });
  }
  writeOutput(outDir, 'criteria.csv', toCsv(criteriaRows));

  // ruin Monte Carlo of the original 100x / 85 % setup (descriptive)
  const ruinRows: Row[] = [];
  // k3-O is pre-registered; k2-O (two closed candles, entering as the 3rd opens, the
  // closest to the live bot that counted the forming candle) is added as descriptive.
  const samples: { id: string; list: TradeRecord[] }[] = [];
  for (const cellId of [PRIMARY, 'k2-O']) {
    const oos = cellTrades(cellId, OOS);
    samples.push({ id: `${cellId}-U12-OOS`, list: oos });
    samples.push({ id: `${cellId}-XRPUSDT-OOS`, list: oos.filter((t) => t.symbol === 'XRPUSDT') });
  }
  for (const sample of samples) {
    const multipliers = sample.list.map((t) =>
      originalSetupMultiplier(netBps(t.grossBps, t.fundingBps, BASE_COSTS), ORIGINAL_EXPOSURE),
    );
    if (multipliers.length === 0) continue;
    for (const length of [50, 100, 250]) {
      const r = ruinMonteCarlo(multipliers, length, paths, seededRandom(1));
      ruinRows.push({
        sample: sample.id,
        trades_in_sample: multipliers.length,
        mean_equity_return_per_trade: mean(multipliers) - 1,
        p_trade_total_loss: multipliers.filter((m) => m === 0).length / multipliers.length,
        length,
        paths,
        p_ruin_10pct: r.ruinProbability,
        p_half: r.halfProbability,
        median_final: r.medianFinal,
      });
    }
  }
  for (const cellId of [PRIMARY, 'k2-O']) {
    const replay = cellTrades(cellId, WINDOW, 'XRPUSDT').sort((a, b) => a.entryMs - b.entryMs);
    let equity = 1;
    let minEquity = 1;
    let peakEquity = 1;
    let ruinedAt = -1;
    replay.forEach((t, i) => {
      equity *= originalSetupMultiplier(
        netBps(t.grossBps, t.fundingBps, BASE_COSTS),
        ORIGINAL_EXPOSURE,
      );
      minEquity = Math.min(minEquity, equity);
      peakEquity = Math.max(peakEquity, equity);
      if (ruinedAt < 0 && equity <= 0.1) ruinedAt = i + 1;
    });
    ruinRows.push({
      sample: `${cellId}-XRPUSDT-AUG-SEP-2025-replay`,
      trades_in_sample: replay.length,
      final_equity: equity,
      min_equity: minEquity,
      peak_equity: peakEquity,
      ruined_after_trade: ruinedAt,
    });
  }
  writeOutput(outDir, 'ruin.csv', toCsv(ruinRows));

  writeOutput(
    outDir,
    `trades-${PRIMARY}.csv`,
    toCsv(
      trades
        .filter((t) => t.cell === PRIMARY)
        .map((t) => ({
          symbol: t.symbol,
          side: t.dir === 1 ? 'LONG' : 'SHORT',
          entry: new Date(t.entryMs).toISOString(),
          exit: new Date(t.exitMs).toISOString(),
          gross_bps: t.grossBps,
          funding_bps: t.fundingBps,
          net_bps: netBps(t.grossBps, t.fundingBps, BASE_COSTS),
          reason: t.reason,
          chain: t.chainPosition,
        })),
    ),
  );

  // ---------------------------------------------------------------- summary
  const lines: string[] = ['# Candle-run H8 v1 — summary', ''];
  lines.push('## H8a (gross, OOS CIs 97.5 %, IS/window 95 %)', '');
  lines.push(
    markdownTable(
      [
        'evento',
        'periodo',
        'n',
        'P(c1)',
        'P(c1) azar',
        'dif. c1',
        'P(c1c2c3)',
        'azar',
        'fwd3 bps',
        'fwd3 azar',
        'dif. fwd3',
        'fwd5',
        'base verde',
      ],
      eventRows.map((r) => [
        String(r.event),
        String(r.period),
        String(r.n),
        pct(Number(r.c1)),
        pct(Number(r.c1_matched)),
        `${num(Number(r.c1_diff) * 100)} [${num(Number(r.c1_diff_low) * 100)}, ${num(Number(r.c1_diff_high) * 100)}] pp`,
        pct(Number(r.c123)),
        pct(Number(r.c123_matched)),
        `${num(Number(r.fwd3))} [${num(Number(r.fwd3_low))}, ${num(Number(r.fwd3_high))}]`,
        num(Number(r.fwd3_matched)),
        `${num(Number(r.fwd3_diff))} [${num(Number(r.fwd3_diff_low))}, ${num(Number(r.fwd3_diff_high))}]`,
        num(Number(r.fwd5)),
        pct(Number(r.base_p_green)),
      ]),
    ),
  );
  lines.push('', '## H8b cells (net bps per trade, base costs 14 bps + funding)', '');
  lines.push(
    markdownTable(
      [
        'celda',
        'periodo',
        'n',
        'bruto',
        'funding',
        'neto [IC 95 %]',
        'acierto',
        'costes/bruto',
        'min. mediana',
        'DD 1 %',
        'total 1 %',
      ],
      cellRows.map((r) => {
        const p = portfolios.get(`${r.cell}|${r.period}`)!;
        return [
          String(r.cell),
          String(r.period),
          String(r.n),
          num(Number(r.gross_bps)),
          num(Number(r.funding_bps)),
          `${num(Number(r.net_bps))} [${num(Number(r.net_low))}, ${num(Number(r.net_high))}]`,
          pct(Number(r.win_rate)),
          pct(Number(r.cost_share)),
          num(Number(r.median_minutes), 0),
          pct(p.maxDrawdown),
          pct(p.total),
        ];
      }),
    ),
  );
  lines.push('', '## Controls', '');
  lines.push(
    markdownTable(
      ['celda', 'periodo', 'real', 'azar media', 'azar p95', 'rango', 'invertida', 'sin filtros'],
      controlRows.map((r) => [
        String(r.cell),
        String(r.period),
        num(Number(r.real_net_bps)),
        num(Number(r.random_time_mean)),
        num(Number(r.random_time_p95)),
        num(Number(r.random_time_rank), 3),
        `${num(Number(r.inverted_net_bps))} [${num(Number(r.inverted_low))}, ${num(Number(r.inverted_high))}]`,
        `${num(Number(r.no_filter_net_bps))} [${num(Number(r.no_filter_low))}, ${num(Number(r.no_filter_high))}] (n=${r.no_filter_n})`,
      ]),
    ),
  );
  lines.push('', `Deflated-Sharpe benchmark (per day) ${num(sr0, 4)}.`, '');
  lines.push('## Criteria', '');
  for (const row of criteriaRows) lines.push(`- ${JSON.stringify(row)}`);
  lines.push('', '## Ruin (original 100x / 85 %)', '');
  for (const row of ruinRows) lines.push(`- ${JSON.stringify(row)}`);
  lines.push(
    '',
    `H8a per k: ${JSON.stringify(h8a)}; HP ${PRIMARY}: ${criteria.get(PRIMARY)!.all}.`,
  );
  writeOutput(outDir, 'summary.md', `${lines.join('\n')}\n`);
  process.stdout.write(`${lines.join('\n')}\n\nOutputs in ${outDir}\n`);
  return 0;
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
    process.exit(1);
  });
