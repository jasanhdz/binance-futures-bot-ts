/**
 * research:backtest:funding-study — runs the pre-registered funding carry study v1
 * (docs/research/reports/2026-12-funding-carry-v1.md) on cached public data and writes
 * CSVs plus a markdown summary. Offline: download the data first.
 */
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { blockBootstrapCi, expectedMaxSharpe, mean, probabilisticSharpe } from '../lib/stats';
import { DAY_MS, type Panel, selectSymbols } from './bars';
import { firstActiveIndex, percentileRank, randomizedSignals } from './controls';
import { type LoadedData, loadData, loadSpotHourly, panelAt } from './data';
import {
  type BacktestResult,
  type CostConfig,
  type SizingConfig,
  type Strategy,
  runBacktest,
} from './engine';
import {
  type Recorder,
  SPOT_SUFFIX,
  alwaysOnDecider,
  cashCarryDecider,
  emptyRecorder,
  fundingFilterStrategy,
  hedgeStrategy,
  maskedStrategy,
  matrixDecider,
  randomXsWeights,
  spotSymbol,
  xsCarryStrategy,
} from './funding';
import {
  type PeriodMetrics,
  annualizedSharpe,
  costTotals,
  dailyEquity,
  periodMetrics,
  periodReturns,
  yearlyBreakdown,
} from './metrics';
import {
  type Row,
  ci,
  equityCsv,
  markdownTable,
  metricsRow,
  num,
  pct,
  toCsv,
  tradesCsv,
  writeOutput,
} from './report';
import { type TrendRule, buyAndHold, matrixStrategy, trendStrategy } from './strategies';

const HELP = `
Usage: npm run research:backtest:funding-study -- [options]

Runs the pre-registered funding carry study v1 (16 cells: 6 cross-sectional carry "xs",
4 funding filters over the frozen trend candidate ens-1d-LS "ff", 6 spot/perp
cash-and-carry "cc"), with random/inverted/always-on controls, benchmarks, cost
sensitivity, funding vs price PnL decomposition, yearly tables, correlations and the
deflated Sharpe. Offline: reads cached public data only.

Download first:
  S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
  npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind klines --market spot --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30

Options:
  --cache-dir <dir>     public data cache (default research/data/cache/binance-public)
  --out-dir <dir>       outputs (default research/data/cache/reports/funding-v1)
  --seeds <n>           random-control seeds per cell (default 200, pre-registered)
  --help                show this help

Outputs: cells.csv, criteria.csv, controls.csv, yearly.csv, sensitivity.csv,
benchmarks.csv, funding-regime.csv, correlations.csv, carry-risk.csv, coverage.csv,
equity-*.csv, trades-*.csv, summary.md.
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
const U2 = ['BTCUSDT', 'ETHUSDT'];
const DATA_FROM = '2020-01-01';
const DATA_TO = '2026-11-30';
const IS: readonly [string, string] = ['2020-01-01', '2023-12-31'];
const OOS: readonly [string, string] = ['2024-01-01', '2026-11-30'];
const OOS_YEARS = ['2024', '2025', '2026'];
const PRIMARIES = ['xs-7d-r1d', 'cc-7d-20'];
const BOOTSTRAP = { iterations: 2000, seed: 1 };
const PERP_FEE = 5;
const SPOT_FEE = 10;
const CAPITAL_PER_NOTIONAL = 1.5;
const LIQUIDATION_PROXY = 0.4;

/** The frozen trend candidate (trend study v1), rules in days on 1d bars. */
const ENS_RULES: readonly TrendRule[] = [
  { kind: 'tsmom', lookback: 20 },
  { kind: 'tsmom', lookback: 60 },
  { kind: 'tsmom', lookback: 120 },
  { kind: 'donchian', entry: 20, exit: 10 },
  { kind: 'donchian', entry: 55, exit: 20 },
  { kind: 'ema', fast: 20, slow: 100 },
];
const ens = (): Strategy => trendStrategy('ens-1d-LS', ENS_RULES, false);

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

type Family = 'xs' | 'ff' | 'cc';

interface Cell {
  readonly id: string;
  readonly family: Family;
  readonly lookbackDays: number;
  readonly rebalanceEvery: number;
  readonly thresholdAnnual: number;
  readonly action?: 'skip' | 'half';
}

function studyCells(): Cell[] {
  const cells: Cell[] = [];
  for (const rebalance of [1, 7]) {
    for (const days of [1, 3, 7]) {
      cells.push({
        id: `xs-${days}d-r${rebalance}d`,
        family: 'xs',
        lookbackDays: days,
        rebalanceEvery: rebalance,
        thresholdAnnual: 0,
      });
    }
  }
  for (const theta of [25, 50]) {
    for (const action of ['skip', 'half'] as const) {
      cells.push({
        id: `ff-${theta}-${action}`,
        family: 'ff',
        lookbackDays: 7,
        rebalanceEvery: 1,
        thresholdAnnual: theta / 100,
        action,
      });
    }
  }
  for (const days of [3, 7]) {
    for (const theta of [10, 20, 30]) {
      cells.push({
        id: `cc-${days}d-${theta}`,
        family: 'cc',
        lookbackDays: days,
        rebalanceEvery: 1,
        thresholdAnnual: theta / 100,
      });
    }
  }
  return cells;
}

interface Recorders {
  readonly eligible?: Recorder;
  readonly mask?: Recorder;
  readonly state?: Recorder;
}

function cellStrategy(cell: Cell, bases: readonly string[], recorders: Recorders = {}): Strategy {
  switch (cell.family) {
    case 'xs':
      return xsCarryStrategy(cell.id, {
        lookbackDays: cell.lookbackDays,
        grossWeight: 1,
        fraction: 1 / 3,
        eligibleRecorder: recorders.eligible,
      });
    case 'ff':
      return fundingFilterStrategy(cell.id, ens(), {
        lookbackDays: cell.lookbackDays,
        thresholdAnnual: cell.thresholdAnnual,
        action: cell.action ?? 'skip',
        maskRecorder: recorders.mask,
      });
    case 'cc':
      return hedgeStrategy(
        cell.id,
        {
          bases,
          lookbackDays: cell.lookbackDays,
          capitalPerNotional: CAPITAL_PER_NOTIONAL,
          stateRecorder: recorders.state,
        },
        cashCarryDecider(cell.lookbackDays, cell.thresholdAnnual, cell.thresholdAnnual / 2),
      );
  }
}

interface CostScenario {
  readonly id: string;
  readonly feeMultiplier: number;
  readonly slippageBps: number;
  readonly fundingMultiplier: number;
}

const COST_SCENARIOS: readonly CostScenario[] = [
  { id: 'base', feeMultiplier: 1, slippageBps: 3, fundingMultiplier: 1 },
  { id: 'fee2x', feeMultiplier: 2, slippageBps: 3, fundingMultiplier: 1 },
  { id: 'fee3x', feeMultiplier: 3, slippageBps: 3, fundingMultiplier: 1 },
  { id: 'slip5', feeMultiplier: 1, slippageBps: 5, fundingMultiplier: 1 },
  { id: 'funding0', feeMultiplier: 1, slippageBps: 3, fundingMultiplier: 0 },
  { id: 'pessimistic', feeMultiplier: 2, slippageBps: 5, fundingMultiplier: 1 },
];

function costsFor(scenario: CostScenario): Partial<CostConfig> {
  return {
    takerFeeBps: PERP_FEE * scenario.feeMultiplier,
    slippageBps: scenario.slippageBps,
    slippageVolCoef: 0,
    fundingMultiplier: scenario.fundingMultiplier,
    takerFeeBpsBySymbol: Object.fromEntries(
      U12.map((symbol) => [spotSymbol(symbol), SPOT_FEE * scenario.feeMultiplier]),
    ),
  };
}

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`);
}

function dayOf(closeTimeMs: number): string {
  return new Date(closeTimeMs - 1).toISOString().slice(0, 10);
}

function dailyReturnMap(result: BacktestResult): Map<string, number> {
  const series = dailyEquity(result);
  const map = new Map<string, number>();
  for (let i = 1; i < series.days.length; i += 1) {
    map.set(series.days[i], series.equity[i] / series.equity[i - 1] - 1);
  }
  return map;
}

function correlation(a: Map<string, number>, b: Map<string, number>, from: string, to: string) {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [day, x] of a) {
    const y = b.get(day);
    if (day < from || day > to || y === undefined) continue;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    xs.push(x);
    ys.push(y);
  }
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i += 1) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : Number.NaN;
}

/** PnL decomposition of a period: price, funding received, trading costs, cost share. */
interface Decomposition {
  readonly pricePnl: number;
  readonly fundingReceived: number;
  readonly fees: number;
  readonly slippage: number;
  readonly preCost: number;
  readonly net: number;
  /** (fees + slippage) / (price PnL + funding received); NaN when that is ≤ 0. */
  readonly tradingCostShare: number;
  /** Funding PnL and price PnL as % of the starting equity of the period. */
  readonly fundingPct: number;
  readonly pricePct: number;
}

function decompose(result: BacktestResult, from: string, to: string): Decomposition {
  const c = costTotals(result, from, to);
  const fundingReceived = -c.funding;
  const preCost = c.grossPnl + fundingReceived;
  const start = periodReturns(dailyEquity(result), from, to).startEquity;
  return {
    pricePnl: c.grossPnl,
    fundingReceived,
    fees: c.fees,
    slippage: c.slippage,
    preCost,
    net: preCost - c.fees - c.slippage,
    tradingCostShare: preCost > 0 ? (c.fees + c.slippage) / preCost : Number.NaN,
    fundingPct: fundingReceived / start,
    pricePct: c.grossPnl / start,
  };
}

function firstFiniteIndex(matrix: Readonly<Record<string, Float64Array>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [symbol, values] of Object.entries(matrix)) {
    let index = values.length;
    for (let t = 0; t < values.length; t += 1) {
      if (Number.isFinite(values[t])) {
        index = t;
        break;
      }
    }
    out[symbol] = index;
  }
  return out;
}

function quantileOf(values: readonly number[], q: number): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))];
}

interface Outcome {
  readonly cell: Cell;
  readonly result: BacktestResult;
  readonly is: PeriodMetrics;
  readonly oos: PeriodMetrics;
  readonly decIs: Decomposition;
  readonly decOos: Decomposition;
  readonly recorders: Recorders;
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir = optionValue(argv, '--out-dir') ?? `${__dirname}/../data/cache/reports/funding-v1`;
  const seeds = Number(optionValue(argv, '--seeds') ?? '200');
  const cells = studyCells();
  const bonferroniConfidence = 1 - 0.05 / cells.length;

  log(`loading data from ${cacheDir}`);
  const data = loadData(cacheDir, U12, DATA_FROM, DATA_TO);
  const spot = loadSpotHourly(cacheDir, U12, DATA_FROM, DATA_TO);
  writeOutput(
    outDir,
    'coverage.csv',
    toCsv([...data.coverage, ...spot.coverage].map((c) => ({ ...c }))),
  );
  for (const c of [...data.coverage, ...spot.coverage]) {
    log(`${c.symbol}: ${c.firstDay} → ${c.lastDay}, ${c.hourlyBars} h, ${c.missingHours} missing`);
  }
  const perp = panelAt(data, U12, DAY_MS);
  const merged: LoadedData = { ...data, hourly: { ...data.hourly, ...spot.hourly } };
  const hedgeSymbols = [...U12, ...U12.map(spotSymbol)];
  const hedge = panelAt(merged, hedgeSymbols, DAY_MS);
  const hedgeU2 = selectSymbols(hedge, [...U2, ...U2.map(spotSymbol)]);
  if (hedge.openTimeMs[0] !== perp.openTimeMs[0]) throw new Error('panel grids differ');

  const run = (
    strategy: Strategy,
    panel: Panel,
    sizing: Partial<SizingConfig>,
    rebalanceEvery = 1,
    scenario: CostScenario = COST_SCENARIOS[0],
  ) =>
    runBacktest({
      panel,
      funding: data.funding,
      strategy,
      costs: costsFor(scenario),
      sizing,
      rebalanceEveryBars: rebalanceEvery,
    });
  const panelOf = (cell: Cell) => (cell.family === 'cc' ? hedge : perp);
  const sizingOf = (cell: Cell) => (cell.family === 'ff' ? TREND_SIZING : FIXED_SIZING);

  // 1. All cells (U12, base costs) with recorders for the controls.
  const n = perp.openTimeMs.length;
  const outcomes: Outcome[] = [];
  const cellRows: Row[] = [];
  const yearlyRows: Row[] = [];
  const decompositionRow = (d: Decomposition): Row => ({
    price_pnl: d.pricePnl,
    funding_received: d.fundingReceived,
    pre_cost_pnl: d.preCost,
    trading_cost_share: d.tradingCostShare,
    funding_pct_start_equity: d.fundingPct,
    price_pct_start_equity: d.pricePct,
  });
  const yearRows = (id: string, universe: string, result: BacktestResult): void => {
    for (const year of yearlyBreakdown(result)) {
      const d = decompose(result, `${year.year}-01-01`, `${year.year}-12-31`);
      yearlyRows.push({ universe, cell: id, ...year, ...decompositionRow(d) });
    }
  };
  for (const cell of cells) {
    const recorders: Recorders =
      cell.family === 'xs'
        ? { eligible: emptyRecorder(U12, n) }
        : cell.family === 'ff'
          ? { mask: emptyRecorder(U12, n) }
          : { state: emptyRecorder(U12, n) };
    const result = run(
      cellStrategy(cell, U12, recorders),
      panelOf(cell),
      sizingOf(cell),
      cell.rebalanceEvery,
    );
    const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
    const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
    const decIs = decompose(result, IS[0], IS[1]);
    const decOos = decompose(result, OOS[0], OOS[1]);
    outcomes.push({ cell, result, is, oos, decIs, decOos, recorders });
    cellRows.push({
      universe: 'U12',
      cell: cell.id,
      period: 'IS',
      ...metricsRow(is),
      ...decompositionRow(decIs),
    });
    cellRows.push({
      universe: 'U12',
      cell: cell.id,
      period: 'OOS',
      ...metricsRow(oos),
      ...decompositionRow(decOos),
    });
    yearRows(cell.id, 'U12', result);
    log(`${cell.id}: IS Sharpe ${is.sharpe.toFixed(2)}, OOS Sharpe ${oos.sharpe.toFixed(2)}`);
  }
  // cc on U2 (robustness, not new hypotheses).
  const u2Outcomes = new Map<string, { is: PeriodMetrics; oos: PeriodMetrics }>();
  for (const cell of cells.filter((c) => c.family === 'cc')) {
    const result = run(cellStrategy(cell, U2), hedgeU2, FIXED_SIZING);
    const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
    const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
    u2Outcomes.set(cell.id, { is, oos });
    cellRows.push({
      universe: 'U2',
      cell: cell.id,
      period: 'IS',
      ...metricsRow(is),
      ...decompositionRow(decompose(result, IS[0], IS[1])),
    });
    cellRows.push({
      universe: 'U2',
      cell: cell.id,
      period: 'OOS',
      ...metricsRow(oos),
      ...decompositionRow(decompose(result, OOS[0], OOS[1])),
    });
  }
  for (const id of PRIMARIES) {
    const outcome = outcomes.find((o) => o.cell.id === id);
    if (!outcome) continue;
    writeOutput(outDir, `equity-${id}.csv`, equityCsv(outcome.result));
    writeOutput(outDir, `trades-${id}.csv`, tradesCsv(outcome.result));
  }

  // 2. Benchmarks and reference strategies.
  const fixed1x: Partial<SizingConfig> = {
    mode: 'fixed',
    maxGrossLeverage: 2,
    rebalanceBand: 0.25,
  };
  const references: { id: string; result: BacktestResult }[] = [
    { id: 'ens-1d-LS', result: run(ens(), perp, TREND_SIZING) },
    { id: 'BH-BTC-1x', result: run(buyAndHold('BH-BTC-1x', ['BTCUSDT'], 1, false), perp, fixed1x) },
    { id: 'BH-EW-U12-1x', result: run(buyAndHold('BH-EW-U12-1x', U12), perp, fixed1x) },
  ];
  for (const days of [3, 7]) {
    references.push({
      id: `cc-${days}d-ALWAYS`,
      result: run(
        hedgeStrategy(
          `cc-${days}d-ALWAYS`,
          { bases: U12, lookbackDays: days, capitalPerNotional: CAPITAL_PER_NOTIONAL },
          alwaysOnDecider,
        ),
        hedge,
        FIXED_SIZING,
      ),
    });
  }
  const benchmarkRows: Row[] = [];
  const benchmarkMetrics = new Map<
    string,
    { is: PeriodMetrics; oos: PeriodMetrics; decOos: Decomposition; decIs: Decomposition }
  >();
  for (const { id, result } of references) {
    const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
    const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
    const decIs = decompose(result, IS[0], IS[1]);
    const decOos = decompose(result, OOS[0], OOS[1]);
    benchmarkMetrics.set(id, { is, oos, decIs, decOos });
    benchmarkRows.push({
      benchmark: id,
      period: 'IS',
      ...metricsRow(is),
      ...decompositionRow(decIs),
    });
    benchmarkRows.push({
      benchmark: id,
      period: 'OOS',
      ...metricsRow(oos),
      ...decompositionRow(decOos),
    });
    yearRows(id, 'U12', result);
  }
  benchmarkRows.push({
    benchmark: 'CASH',
    period: 'IS/OOS',
    total_return: 0,
    sharpe: 0,
    max_drawdown: 0,
  });
  writeOutput(outDir, 'benchmarks.csv', toCsv(benchmarkRows));
  const ensResult = references[0].result;
  const ensSignals = ensResult.signals;
  const ensFirst = firstActiveIndex(ensSignals);

  // 3. Controls per cell.
  const controlRows: Row[] = [];
  const controlSummary = new Map<
    string,
    {
      rank: number;
      isRank: number;
      median: number;
      p95: number;
      inverted?: PeriodMetrics;
      invertedIs?: PeriodMetrics;
    }
  >();
  for (const outcome of outcomes) {
    const { cell, result, recorders } = outcome;
    const oosSharpes: number[] = [];
    const isSharpes: number[] = [];
    let stateFirst: Record<string, number> | undefined;
    let maskFirst: Record<string, number> | undefined;
    if (recorders.state) stateFirst = firstFiniteIndex(recorders.state);
    if (recorders.mask) maskFirst = ensFirst;
    for (let seed = 1; seed <= seeds; seed += 1) {
      let strategy: Strategy;
      if (cell.family === 'xs') {
        strategy = matrixStrategy(
          `${cell.id}#random-${seed}`,
          randomXsWeights(result.signals, recorders.eligible!, seed),
        );
      } else if (cell.family === 'ff') {
        const mask = randomizedSignals(recorders.mask!, maskFirst!, seed, true);
        strategy = maskedStrategy(`${cell.id}#random-${seed}`, ens(), mask, cell.action ?? 'skip');
      } else {
        const state = randomizedSignals(recorders.state!, stateFirst!, seed, true);
        strategy = hedgeStrategy(
          `${cell.id}#random-${seed}`,
          { bases: U12, lookbackDays: cell.lookbackDays, capitalPerNotional: CAPITAL_PER_NOTIONAL },
          matrixDecider(state),
        );
      }
      const control = run(strategy, panelOf(cell), sizingOf(cell), cell.rebalanceEvery);
      const series = dailyEquity(control);
      const oos = periodReturns(series, OOS[0], OOS[1]);
      const is = periodReturns(series, IS[0], IS[1]);
      const oosSharpe = annualizedSharpe(oos.returns);
      const isSharpe = annualizedSharpe(is.returns);
      oosSharpes.push(oosSharpe);
      isSharpes.push(isSharpe);
      controlRows.push({
        cell: cell.id,
        seed,
        is_sharpe: isSharpe,
        oos_sharpe: oosSharpe,
        oos_total_return: oos.endEquity / oos.startEquity - 1,
      });
    }
    let inverted: PeriodMetrics | undefined;
    let invertedIs: PeriodMetrics | undefined;
    if (cell.family !== 'cc') {
      const strategy =
        cell.family === 'xs'
          ? xsCarryStrategy(`${cell.id}#inverted`, {
              lookbackDays: cell.lookbackDays,
              grossWeight: 1,
              fraction: 1 / 3,
              inverted: true,
            })
          : fundingFilterStrategy(`${cell.id}#inverted`, ens(), {
              lookbackDays: cell.lookbackDays,
              thresholdAnnual: cell.thresholdAnnual,
              action: cell.action ?? 'skip',
              inverted: true,
            });
      const invertedResult = run(strategy, panelOf(cell), sizingOf(cell), cell.rebalanceEvery);
      inverted = periodMetrics(invertedResult, OOS[0], OOS[1], BOOTSTRAP);
      invertedIs = periodMetrics(invertedResult, IS[0], IS[1], BOOTSTRAP);
    }
    controlSummary.set(cell.id, {
      rank: percentileRank(outcome.oos.sharpe, oosSharpes),
      isRank: percentileRank(outcome.is.sharpe, isSharpes),
      median: quantileOf(oosSharpes, 0.5),
      p95: quantileOf(oosSharpes, 0.95),
      inverted,
      invertedIs,
    });
    log(`controls ${cell.id}: OOS rank ${controlSummary.get(cell.id)!.rank.toFixed(3)}`);
  }
  writeOutput(outDir, 'controls.csv', toCsv(controlRows));

  // 4. Cost sensitivity.
  const sensitivityRows: Row[] = [];
  const sensitivity = new Map<string, Map<string, PeriodMetrics>>();
  for (const outcome of outcomes) {
    const byScenario = new Map<string, PeriodMetrics>([['base', outcome.oos]]);
    for (const scenario of COST_SCENARIOS) {
      if (scenario.id === 'base') continue;
      const result = run(
        cellStrategy(outcome.cell, U12),
        panelOf(outcome.cell),
        sizingOf(outcome.cell),
        outcome.cell.rebalanceEvery,
        scenario,
      );
      const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
      const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
      byScenario.set(scenario.id, oos);
      sensitivityRows.push({
        cell: outcome.cell.id,
        scenario: scenario.id,
        period: 'OOS',
        ...metricsRow(oos),
      });
      sensitivityRows.push({
        cell: outcome.cell.id,
        scenario: scenario.id,
        period: 'IS',
        ...metricsRow(is),
      });
    }
    sensitivity.set(outcome.cell.id, byScenario);
  }
  writeOutput(outDir, 'sensitivity.csv', toCsv(sensitivityRows));
  log('sensitivity done');

  // 5. Funding regime by year (annualized mean funding, share of positive events).
  const regimeRows: Row[] = [];
  const years = ['2020', '2021', '2022', '2023', '2024', '2025', '2026'];
  const regime = new Map<string, { btc: number; u12: number; positive: number }>();
  for (const year of years) {
    const perSymbol: number[] = [];
    let positive = 0;
    let events = 0;
    let btc = Number.NaN;
    for (const symbol of U12) {
      const rows = (data.funding[symbol] ?? []).filter(
        (e) => new Date(e.timeMs).toISOString().slice(0, 4) === year,
      );
      if (rows.length === 0) continue;
      const days = (rows[rows.length - 1].timeMs - rows[0].timeMs) / DAY_MS + 1 / 3;
      const annual = (rows.reduce((acc, e) => acc + e.rate, 0) / days) * 365;
      perSymbol.push(annual);
      positive += rows.filter((e) => e.rate > 0).length;
      events += rows.length;
      if (symbol === 'BTCUSDT') btc = annual;
      regimeRows.push({ year, symbol, annualized_funding: annual, events: rows.length });
    }
    regime.set(year, { btc, u12: mean(perSymbol), positive: positive / events });
    regimeRows.push({
      year,
      symbol: 'U12-mean',
      annualized_funding: mean(perSymbol),
      share_positive: positive / events,
    });
  }
  writeOutput(outDir, 'funding-regime.csv', toCsv(regimeRows));

  // 6. Correlations (OOS and IS daily returns) with BTC buy-and-hold and ens-1d-LS.
  const btcDaily = dailyReturnMap(references[1].result);
  const ensDaily = dailyReturnMap(ensResult);
  const correlationRows: Row[] = [];
  const correlations = new Map<
    string,
    { btc: number; ens: number; btcIs: number; ensIs: number }
  >();
  for (const outcome of outcomes) {
    const daily = dailyReturnMap(outcome.result);
    const record = {
      btc: correlation(daily, btcDaily, OOS[0], OOS[1]),
      ens: correlation(daily, ensDaily, OOS[0], OOS[1]),
      btcIs: correlation(daily, btcDaily, IS[0], IS[1]),
      ensIs: correlation(daily, ensDaily, IS[0], IS[1]),
    };
    correlations.set(outcome.cell.id, record);
    correlationRows.push({
      cell: outcome.cell.id,
      oos_corr_btc: record.btc,
      oos_corr_ens: record.ens,
      is_corr_btc: record.btcIs,
      is_corr_ens: record.ensIs,
    });
  }
  writeOutput(outDir, 'correlations.csv', toCsv(correlationRows));

  // 7. Carry risk (cc): capital efficiency, net delta, liquidation proxy of the short leg.
  const carryRows: Row[] = [];
  const carryRisk = new Map<string, Row>();
  const riskOf = (id: string, result: BacktestResult): Row => {
    let deltaSum = 0;
    let count = 0;
    for (let t = 0; t < result.closeTimeMs.length; t += 1) {
      const day = dayOf(result.closeTimeMs[t]);
      if (day < OOS[0] || day > OOS[1]) continue;
      const net = result.netExposure[t];
      deltaSum += Number.isFinite(net) ? Math.abs(net) : 0;
      count += 1;
    }
    const shorts = result.trades.filter(
      (t) => !t.symbol.endsWith(SPOT_SUFFIX) && t.side === 'SHORT',
    );
    // Pre-registered proxy: rise of the daily high over the short's entry price during the
    // episode (no margin top-up). Supplementary: worst one-day rise (high over the previous
    // close) while the short is held, which even daily margin management cannot absorb.
    let worst = 0;
    let breaches = 0;
    let oosEpisodes = 0;
    let oosBreaches = 0;
    let worstDay = 0;
    let daysOver20 = 0;
    for (const trade of shorts) {
      const series = hedge.series[trade.symbol];
      let max = 0;
      for (let t = 1; t < hedge.openTimeMs.length; t += 1) {
        const open = hedge.openTimeMs[t];
        if (open < trade.entryTimeMs || open >= trade.exitTimeMs) continue;
        if (!Number.isFinite(series.high[t])) continue;
        max = Math.max(max, series.high[t] / trade.entryPrice - 1);
        const oneDay = series.high[t] / series.close[t - 1] - 1;
        if (Number.isFinite(oneDay)) {
          worstDay = Math.max(worstDay, oneDay);
          if (oneDay > 0.2) daysOver20 += 1;
        }
      }
      worst = Math.max(worst, max);
      if (max > LIQUIDATION_PROXY) breaches += 1;
      if (dayOf(trade.entryTimeMs + 1) >= OOS[0]) {
        oosEpisodes += 1;
        if (max > LIQUIDATION_PROXY) oosBreaches += 1;
      }
    }
    const oos = periodMetrics(result, OOS[0], OOS[1], { iterations: 10, seed: 1 });
    return {
      cell: id,
      oos_hedged_notional_over_equity: oos.avgGrossExposure / 2,
      oos_time_active: oos.timeInMarket,
      oos_mean_abs_net_delta: count > 0 ? deltaSum / count : Number.NaN,
      short_episodes: shorts.length,
      worst_adverse_excursion: worst,
      episodes_over_liquidation_proxy: breaches,
      oos_entry_short_episodes: oosEpisodes,
      oos_entry_episodes_over_proxy: oosBreaches,
      worst_one_day_rise_while_short: worstDay,
      short_days_with_rise_over_20pct: daysOver20,
    };
  };
  for (const outcome of outcomes.filter((o) => o.cell.family === 'cc')) {
    const row = riskOf(outcome.cell.id, outcome.result);
    carryRisk.set(outcome.cell.id, row);
    carryRows.push(row);
  }
  for (const ref of references.filter((r) => r.id.endsWith('ALWAYS'))) {
    const row = riskOf(ref.id, ref.result);
    carryRisk.set(ref.id, row);
    carryRows.push(row);
  }
  writeOutput(outDir, 'carry-risk.csv', toCsv(carryRows));
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));

  // 8. Criteria.
  const sharpeVariance = (() => {
    const perDay = outcomes.map((o) => o.oos.sharpe / Math.sqrt(365)).filter(Number.isFinite);
    const m = mean(perDay);
    return perDay.reduce((acc, x) => acc + (x - m) ** 2, 0) / Math.max(1, perDay.length - 1);
  })();
  const sr0 = expectedMaxSharpe(cells.length, sharpeVariance);
  // Descriptive: the same deflation within each family (cells of one family are alike).
  const familySr0 = new Map<Family, number>();
  for (const family of ['xs', 'ff', 'cc'] as const) {
    const perDay = outcomes
      .filter((o) => o.cell.family === family)
      .map((o) => o.oos.sharpe / Math.sqrt(365))
      .filter(Number.isFinite);
    const m = mean(perDay);
    const variance =
      perDay.reduce((acc, x) => acc + (x - m) ** 2, 0) / Math.max(1, perDay.length - 1);
    familySr0.set(family, expectedMaxSharpe(perDay.length, variance));
  }
  const criteriaRows: Row[] = [];
  const criteria = new Map<string, Record<string, boolean | number>>();
  for (const outcome of outcomes) {
    const { oos, is, cell, decOos, result } = outcome;
    const control = controlSummary.get(cell.id)!;
    const ret = periodReturns(dailyEquity(result), OOS[0], OOS[1]);
    const bonferroni = blockBootstrapCi(
      ret.returns.map((value, i) => ({ block: ret.days[i].slice(0, 7), value })),
      { iterations: 10_000, seed: 1, confidence: bonferroniConfidence },
    );
    const yearly = yearlyBreakdown(result).filter((y) => OOS_YEARS.includes(y.year));
    const positiveYears = yearly.filter((y) => y.ret > 0).length;
    const record = {
      C1: oos.meanReturnCi.low > 0,
      C1_bonferroni: bonferroni.low > 0,
      C2: control.rank >= 0.95,
      C3: oos.drawdown.maxDrawdown < 0.35,
      C3_under_10: oos.drawdown.maxDrawdown < 0.1,
      C4: Number.isFinite(decOos.tradingCostShare) && decOos.tradingCostShare < 0.3,
      C5: positiveYears >= 2 && is.sharpe > 0,
      positive_oos_years: positiveYears,
      bonferroni_low_ann: bonferroni.low * 365,
      dsr: probabilisticSharpe(ret.returns, sr0),
      dsr_family: probabilisticSharpe(ret.returns, familySr0.get(cell.family)!),
    };
    const all = record.C1 && record.C2 && record.C3 && record.C4 && record.C5;
    const grid =
      record.C1_bonferroni &&
      record.C2 &&
      record.C3 &&
      record.C4 &&
      record.C5 &&
      record.dsr >= 0.95;
    criteria.set(cell.id, { ...record, all, grid });
    criteriaRows.push({ cell: cell.id, ...record, all, grid, control_rank: control.rank });
  }
  writeOutput(outDir, 'criteria.csv', toCsv(criteriaRows));

  // 9. Summary markdown.
  const lines: string[] = [];
  lines.push('# Funding carry v1 — resumen generado', '');
  lines.push(
    `Celdas: ${cells.length}; semillas por celda: ${seeds}; IC Bonferroni ${(bonferroniConfidence * 100).toFixed(2)} %; Sharpe máximo esperado de ${cells.length} pruebas nulas (anualizado): ${num(sr0 * Math.sqrt(365))}.`,
    '',
  );
  lines.push(
    `Sharpe máximo esperado por familia (anualizado, descriptivo): ${[...familySr0.entries()].map(([f, v]) => `${f} ${num(v * Math.sqrt(365))}`).join(', ')}.`,
    '',
  );
  const metricCols = (m: PeriodMetrics, d: Decomposition): string[] => [
    pct(m.totalReturn),
    pct(m.cagr),
    pct(m.annualVol),
    ci(m.sharpe, m.sharpeCi.low, m.sharpeCi.high),
    ci(m.meanReturnCi.estimate * 100, m.meanReturnCi.low * 100, m.meanReturnCi.high * 100, 1),
    `${pct(m.drawdown.maxDrawdown)} (${m.drawdown.maxDurationDays})`,
    num(m.annualTurnover, 1),
    pct(d.pricePct),
    pct(d.fundingPct),
    pct(d.tradingCostShare, 0),
  ];
  const header = [
    'Celda',
    'Total',
    'CAGR',
    'Vol',
    'Sharpe [IC]',
    'Media anual % [IC]',
    'Max DD (días)',
    'Rotación',
    'PnL precio',
    'PnL funding',
    'Costes/antes',
  ];
  for (const period of ['IS', 'OOS'] as const) {
    lines.push(`## U12 ${period}`, '');
    lines.push(
      markdownTable(
        header,
        outcomes.map((o) => [
          o.cell.id,
          ...metricCols(period === 'IS' ? o.is : o.oos, period === 'IS' ? o.decIs : o.decOos),
        ]),
      ),
      '',
    );
  }
  lines.push('## Referencias', '');
  lines.push(
    markdownTable(
      ['Referencia', 'Periodo', ...header.slice(1)],
      [...benchmarkMetrics.entries()].flatMap(([id, m]) => [
        [id, 'IS', ...metricCols(m.is, m.decIs)],
        [id, 'OOS', ...metricCols(m.oos, m.decOos)],
      ]),
    ),
    '',
  );
  lines.push('## cc en U2 (BTC + ETH)', '');
  lines.push(
    markdownTable(
      ['Celda', 'IS total', 'IS Sharpe', 'OOS total', 'OOS Sharpe [IC]', 'OOS Max DD'],
      [...u2Outcomes.entries()].map(([id, m]) => [
        id,
        pct(m.is.totalReturn),
        num(m.is.sharpe),
        pct(m.oos.totalReturn),
        ci(m.oos.sharpe, m.oos.sharpeCi.low, m.oos.sharpeCi.high),
        pct(m.oos.drawdown.maxDrawdown),
      ]),
    ),
    '',
  );
  lines.push('## Controles', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'Sharpe OOS',
        'Aleatorio mediana',
        'Aleatorio p95',
        'Rango OOS',
        'Rango IS',
        'Invertida OOS (IS)',
      ],
      outcomes.map((o) => {
        const c = controlSummary.get(o.cell.id)!;
        return [
          o.cell.id,
          num(o.oos.sharpe),
          num(c.median),
          num(c.p95),
          num(c.rank, 3),
          num(c.isRank, 3),
          c.inverted ? `${num(c.inverted.sharpe)} (${num(c.invertedIs!.sharpe)})` : '—',
        ];
      }),
    ),
    '',
  );
  lines.push('## Criterios (OOS)', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'C1',
        'C1 Bonf.',
        'C2',
        'C3',
        'C3 < 10 %',
        'C4',
        'C5 (años +)',
        'Todos',
        'Rejilla (HG)',
        'DSR',
        'DSR familia',
      ],
      outcomes.map((o) => {
        const c = criteria.get(o.cell.id)!;
        const mark = (v: boolean | number) => (v ? 'sí' : 'no');
        return [
          o.cell.id,
          mark(c.C1),
          mark(c.C1_bonferroni),
          mark(c.C2),
          mark(c.C3),
          mark(c.C3_under_10),
          mark(c.C4),
          `${mark(c.C5)} (${c.positive_oos_years})`,
          mark(c.all),
          mark(c.grid),
          num(c.dsr as number, 3),
          num(c.dsr_family as number, 3),
        ];
      }),
    ),
    '',
  );
  lines.push('## Sensibilidad (OOS, Sharpe / total)', '');
  lines.push(
    markdownTable(
      ['Celda', ...COST_SCENARIOS.map((s) => s.id)],
      outcomes.map((o) => [
        o.cell.id,
        ...COST_SCENARIOS.map((s) => {
          const m = sensitivity.get(o.cell.id)!.get(s.id)!;
          return `${num(m.sharpe)} / ${pct(m.totalReturn, 0)}`;
        }),
      ]),
    ),
    '',
  );
  lines.push('## Régimen de funding por año (anualizado)', '');
  lines.push(
    markdownTable(
      ['Año', 'BTC', 'Media U12', '% eventos > 0'],
      years.map((y) => {
        const r = regime.get(y)!;
        return [y, pct(r.btc), pct(r.u12), pct(r.positive, 0)];
      }),
    ),
    '',
  );
  lines.push(
    '## Por año (rendimiento neto; precio / funding en % del capital inicial del año)',
    '',
  );
  const yearIds = [...outcomes.map((o) => o.cell.id), 'ens-1d-LS', 'BH-BTC-1x', 'cc-7d-ALWAYS'];
  lines.push(
    markdownTable(
      ['Celda', ...years],
      yearIds.map((id) => [
        id,
        ...years.map((y) => {
          const row = yearlyRows.find((r) => r.cell === id && r.year === y && r.universe === 'U12');
          if (!row) return '—';
          return `${pct(row.ret as number)} (${pct(row.price_pct_start_equity as number, 0)} / ${pct(row.funding_pct_start_equity as number, 0)})`;
        }),
      ]),
    ),
    '',
  );
  lines.push('## Correlaciones diarias', '');
  lines.push(
    markdownTable(
      ['Celda', 'OOS con BTC', 'OOS con ens-1d-LS', 'IS con BTC', 'IS con ens-1d-LS'],
      outcomes.map((o) => {
        const c = correlations.get(o.cell.id)!;
        return [o.cell.id, num(c.btc), num(c.ens), num(c.btcIs), num(c.ensIs)];
      }),
    ),
    '',
  );
  lines.push(
    '## Riesgo del carry (cc; nocional, tiempo y delta en OOS; episodios en toda la muestra)',
    '',
  );
  lines.push(
    markdownTable(
      [
        'Celda',
        'Nocional cubierto / capital',
        'Tiempo activo',
        '|Delta neta| media',
        'Episodios corto (entrada OOS)',
        'Peor subida vs entrada',
        `Episodios > ${LIQUIDATION_PROXY * 100} % (entrada OOS)`,
        'Peor subida en un día',
        'Días > 20 %',
      ],
      [...carryRisk.values()].map((r) => [
        String(r.cell),
        num(r.oos_hedged_notional_over_equity as number),
        pct(r.oos_time_active as number, 0),
        num(r.oos_mean_abs_net_delta as number, 4),
        `${r.short_episodes} (${r.oos_entry_short_episodes})`,
        pct(r.worst_adverse_excursion as number),
        `${r.episodes_over_liquidation_proxy} (${r.oos_entry_episodes_over_proxy})`,
        pct(r.worst_one_day_rise_while_short as number),
        String(r.short_days_with_rise_over_20pct),
      ]),
    ),
    '',
  );
  writeOutput(outDir, 'summary.md', `${lines.join('\n')}\n`);
  writeOutput(outDir, 'cells.csv', toCsv(cellRows));
  log(`done → ${outDir}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${(error as Error).stack ?? (error as Error).message}\n`);
    process.exitCode = 2;
  },
);
