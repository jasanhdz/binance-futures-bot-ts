/**
 * research:backtest:xsmom-study — runs the pre-registered cross-sectional momentum study
 * v1 (docs/research/reports/2026-12-xsmom-v1.md) on cached public data and writes CSVs
 * plus a markdown summary. Offline: download the data first.
 */
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import { blockBootstrapCi, expectedMaxSharpe, mean, probabilisticSharpe } from '../lib/stats';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { DAY_MS, type Panel, selectSymbols } from './bars';
import { percentileRank } from './controls';
import {
  type RebalanceRecord,
  type XsMomentumConfig,
  eligibleUniverseLong,
  randomMembershipStrategy,
  xsMomentumStrategy,
} from './crossSectional';
import { loadData, panelAt } from './data';
import {
  type BacktestResult,
  type CostConfig,
  type SizingConfig,
  type Strategy,
  DEFAULT_COSTS,
  runBacktest,
  weeklySchedule,
} from './engine';
import {
  type PeriodMetrics,
  annualizedSharpe,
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
import { type TrendRule, buyAndHold, trendStrategy } from './strategies';

const HELP = `
Usage: npm run research:backtest:xsmom-study -- [options]

Runs the pre-registered cross-sectional momentum study v1 (24 cells on the U30 universe
with point-in-time eligibility, weekly rebalance, matched random and inverted-ranking
controls, equal-weight / BTC / cash benchmarks, cost sensitivity, primary-cell
sensitivities, deflated Sharpe, and correlation with BTC and with the frozen trend
candidate ens-1d-LS) on cached public data (1h monthly klines + fundingRate). Offline.

Download first (the 12 trend-study symbols plus):
  S=BCHUSDT,EOSUSDT,ETCUSDT,XLMUSDT,ATOMUSDT,XTZUSDT,VETUSDT,ALGOUSDT,UNIUSDT,FILUSDT,AAVEUSDT,MATICUSDT,FTMUSDT,NEARUSDT,LUNAUSDT,WAVESUSDT,THETAUSDT,ICPUSDT
  npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30

Options:
  --cache-dir <dir>   public data cache (default research/data/cache/binance-public)
  --out-dir <dir>     outputs (default research/data/cache/reports/xsmom-v1)
  --seeds <n>         random-control seeds per cell (default 200, pre-registered)
  --help              show this help

Outputs: cells.csv, criteria.csv, controls.csv, controls-summary.csv, yearly.csv,
monthly.csv, sensitivity.csv, primary-sensitivity.csv, benchmarks.csv,
correlations.csv, eligibility.csv, coverage.csv, equity-*.csv, trades-*.csv, summary.md.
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
const EXTRA = [
  'BCHUSDT',
  'EOSUSDT',
  'ETCUSDT',
  'XLMUSDT',
  'ATOMUSDT',
  'XTZUSDT',
  'VETUSDT',
  'ALGOUSDT',
  'UNIUSDT',
  'FILUSDT',
  'AAVEUSDT',
  'MATICUSDT',
  'FTMUSDT',
  'NEARUSDT',
  'LUNAUSDT',
  'WAVESUSDT',
  'THETAUSDT',
  'ICPUSDT',
];
const U30 = [...U12, ...EXTRA];
const DATA_FROM = '2020-01-01';
const DATA_TO = '2026-11-30';
const IS: readonly [string, string] = ['2020-01-01', '2023-12-31'];
const OOS: readonly [string, string] = ['2024-01-01', '2026-11-30'];
const OOS_YEARS = ['2024', '2025', '2026'];
const PRIMARY = 'L14-va-T3-LS';
const TREND_CANDIDATE = 'ens-1d-LS';
const BOOTSTRAP = { iterations: 2000, seed: 1 };
const MONDAY = weeklySchedule(1, 0);
const THURSDAY = weeklySchedule(4, 0);

const BASE_CONFIG: Omit<XsMomentumConfig, 'lookbackDays' | 'ranking' | 'fraction' | 'side'> = {
  skipDays: 0,
  weighting: 'inverseVol',
  targetVol: 0.2,
  maxGross: 2,
  volLookbackDays: 60,
  eligibility: { minBars: 61, advDays: 30, minAdvUsd: 10_000_000 },
  minEligible: 6,
};

const FIXED_SIZING: Partial<SizingConfig> = {
  mode: 'fixed',
  maxGrossLeverage: 2,
  rebalanceBand: 0.25,
};

interface Cell {
  readonly id: string;
  readonly config: XsMomentumConfig;
}

function studyCells(): Cell[] {
  const cells: Cell[] = [];
  for (const lookbackDays of [7, 14, 28]) {
    for (const ranking of ['raw', 'volAdjusted'] as const) {
      for (const [bucket, fraction] of [
        ['T3', 1 / 3],
        ['Q5', 1 / 5],
      ] as const) {
        for (const side of ['LS', 'LO'] as const) {
          cells.push({
            id: `L${lookbackDays}-${ranking === 'raw' ? 'raw' : 'va'}-${bucket}-${side}`,
            config: { ...BASE_CONFIG, lookbackDays, ranking, fraction, side },
          });
        }
      }
    }
  }
  return cells;
}

const COST_SCENARIOS: readonly { id: string; costs: Partial<CostConfig> }[] = [
  { id: 'base', costs: {} },
  { id: 'fee10', costs: { takerFeeBps: 10 } },
  { id: 'fee15', costs: { takerFeeBps: 15 } },
  { id: 'slip5', costs: { slippageBps: 5 } },
  { id: 'funding0', costs: { fundingMultiplier: 0 } },
  { id: 'funding2', costs: { fundingMultiplier: 2 } },
  { id: 'pessimistic', costs: { takerFeeBps: 10, slippageBps: 5 } },
];

/** Frozen trend candidate from the trend study v1 (same rules, sizing and costs). */
const TREND_RULES: readonly TrendRule[] = [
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

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`);
}

function dailyReturnMap(result: BacktestResult): Map<string, number> {
  const series = dailyEquity(result);
  const map = new Map<string, number>();
  for (let i = 1; i < series.days.length; i += 1) {
    map.set(series.days[i], series.equity[i] / series.equity[i - 1] - 1);
  }
  return map;
}

/** Monday (UTC) of the week containing `day`. */
function weekOf(day: string): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  const weekday = (new Date(ms).getUTCDay() + 6) % 7; // Monday = 0
  return new Date(ms - weekday * DAY_MS).toISOString().slice(0, 10);
}

function compound(
  daily: Map<string, number>,
  key: (day: string) => string,
  from: string,
  to: string,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [day, r] of daily) {
    if (day < from || day > to) continue;
    const k = key(day);
    out.set(k, (1 + (out.get(k) ?? 0)) * (1 + r) - 1);
  }
  return out;
}

function correlation(a: Map<string, number>, b: Map<string, number>): number {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [key, x] of a) {
    const y = b.get(key);
    if (y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    xs.push(x);
    ys.push(y);
  }
  if (xs.length < 3) return Number.NaN;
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
  return sxy / Math.sqrt(sxx * syy);
}

/** Sharpe and total of a daily-rebalanced 50/50 mix over [from, to]. */
function mix(
  a: Map<string, number>,
  b: Map<string, number>,
  from: string,
  to: string,
): { sharpe: number; total: number; ci: { low: number; high: number } } {
  const days: string[] = [];
  const returns: number[] = [];
  for (const [day, x] of a) {
    const y = b.get(day);
    if (day < from || day > to || y === undefined) continue;
    days.push(day);
    returns.push(0.5 * x + 0.5 * y);
  }
  const sharpeCi = blockBootstrapCi(
    returns.map((value, i) => ({ block: days[i].slice(0, 7), value })),
    { ...BOOTSTRAP, statistic: annualizedSharpe },
  );
  return {
    sharpe: annualizedSharpe(returns),
    total: returns.reduce((acc, r) => acc * (1 + r), 1) - 1,
    ci: { low: sharpeCi.low, high: sharpeCi.high },
  };
}

interface CellOutcome {
  readonly cell: Cell;
  readonly result: BacktestResult;
  readonly records: readonly RebalanceRecord[];
  readonly is: PeriodMetrics;
  readonly oos: PeriodMetrics;
  readonly monthly: Map<string, number>;
}

function monthlyReturns(result: BacktestResult): Map<string, number> {
  return compound(dailyReturnMap(result), (day) => day.slice(0, 7), DATA_FROM, DATA_TO);
}

/** C5: ≥ 2 of 3 OOS years positive and OOS total > 0 without the best OOS month. */
function concentration(
  result: BacktestResult,
  monthly: Map<string, number>,
): {
  positiveYears: number;
  bestMonth: string;
  bestMonthReturn: number;
  exBestTotal: number;
  pass: boolean;
} {
  const years = new Map(yearlyBreakdown(result).map((y) => [y.year, y.ret]));
  const positiveYears = OOS_YEARS.filter((year) => (years.get(year) ?? 0) > 0).length;
  const oosMonths = [...monthly.entries()].filter(
    ([month]) => month >= OOS[0].slice(0, 7) && month <= OOS[1].slice(0, 7),
  );
  let best = oosMonths[0];
  for (const entry of oosMonths) if (entry[1] > best[1]) best = entry;
  const exBestTotal =
    oosMonths.filter((entry) => entry !== best).reduce((acc, [, r]) => acc * (1 + r), 1) - 1;
  return {
    positiveYears,
    bestMonth: best[0],
    bestMonthReturn: best[1],
    exBestTotal,
    pass: positiveYears >= 2 && exBestTotal > 0,
  };
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir = optionValue(argv, '--out-dir') ?? `${__dirname}/../data/cache/reports/xsmom-v1`;
  const seeds = Number(optionValue(argv, '--seeds') ?? '200');
  const cells = studyCells();
  const bonferroniConfidence = 1 - 0.05 / cells.length;

  log(`loading data from ${cacheDir}`);
  const data = loadData(cacheDir, U30, DATA_FROM, DATA_TO);
  writeOutput(outDir, 'coverage.csv', toCsv(data.coverage.map((c) => ({ ...c }))));
  for (const c of data.coverage) {
    log(
      `${c.symbol}: ${c.firstDay} → ${c.lastDay}, ${c.hourlyBars} h, ${c.missingHours} missing h, ${c.fundingEvents} funding`,
    );
    if (c.hourlyBars === 0) throw new Error(`no klines for ${c.symbol}: download first`);
  }
  const panel = panelAt(data, U30, DAY_MS);
  const panelU12 = selectSymbols(panel, U12);

  const run = (
    strategy: Strategy,
    options: {
      costs?: Partial<CostConfig>;
      sizing?: Partial<SizingConfig>;
      schedule?: (closeTimeMs: number) => boolean;
      on?: Panel;
    } = {},
  ) =>
    runBacktest({
      panel: options.on ?? panel,
      funding: data.funding,
      strategy,
      costs: { ...DEFAULT_COSTS, ...options.costs },
      sizing: options.sizing ?? FIXED_SIZING,
      rebalanceAt: options.schedule ?? MONDAY,
    });

  // 1. All cells, base costs.
  const outcomes: CellOutcome[] = [];
  const cellRows: Row[] = [];
  const yearlyRows: Row[] = [];
  const monthlyRows: Row[] = [];
  for (const cell of cells) {
    const records: RebalanceRecord[] = [];
    const result = run(xsMomentumStrategy(cell.id, cell.config, (r) => records.push(r)));
    const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
    const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
    const monthly = monthlyReturns(result);
    outcomes.push({ cell, result, records, is, oos, monthly });
    cellRows.push({ cell: cell.id, period: 'IS', ...metricsRow(is) });
    cellRows.push({ cell: cell.id, period: 'OOS', ...metricsRow(oos) });
    for (const year of yearlyBreakdown(result)) yearlyRows.push({ series: cell.id, ...year });
    for (const [month, ret] of monthly) monthlyRows.push({ series: cell.id, month, ret });
    log(`${cell.id}: IS Sharpe ${is.sharpe.toFixed(2)}, OOS Sharpe ${oos.sharpe.toFixed(2)}`);
  }
  writeOutput(outDir, 'cells.csv', toCsv(cellRows));
  const primary = outcomes.find((o) => o.cell.id === PRIMARY)!;
  writeOutput(outDir, `equity-${PRIMARY}.csv`, equityCsv(primary.result));
  writeOutput(outDir, `trades-${PRIMARY}.csv`, tradesCsv(primary.result));
  writeOutput(
    outDir,
    'eligibility.csv',
    toCsv(
      primary.records.map((r) => ({
        decision: new Date(primary.result.closeTimeMs[r.index]).toISOString().slice(0, 10),
        eligible: r.eligible.length,
        long: r.long.join(' '),
        short: r.short.join(' '),
        symbols: r.eligible.join(' '),
      })),
    ),
  );

  // 2. Controls: matched random memberships and inverted ranking.
  const controlRows: Row[] = [];
  const controlSummaryRows: Row[] = [];
  const controlSummary = new Map<
    string,
    {
      rank: number;
      isRank: number;
      median: number;
      p95: number;
      medianTurnover: number;
      inverted: PeriodMetrics;
      invertedIs: PeriodMetrics;
    }
  >();
  for (const outcome of outcomes) {
    const { cell } = outcome;
    const oosSharpes: number[] = [];
    const isSharpes: number[] = [];
    const turnovers: number[] = [];
    for (let seed = 1; seed <= seeds; seed += 1) {
      const control = run(randomMembershipStrategy(cell.id, cell.config, outcome.records, seed));
      const series = dailyEquity(control);
      const oos = periodReturns(series, OOS[0], OOS[1]);
      const is = periodReturns(series, IS[0], IS[1]);
      const oosSharpe = annualizedSharpe(oos.returns);
      const isSharpe = annualizedSharpe(is.returns);
      let traded = 0;
      let equitySum = 0;
      let count = 0;
      for (let t = 0; t < control.closeTimeMs.length; t += 1) {
        const day = new Date(control.closeTimeMs[t] - 1).toISOString().slice(0, 10);
        if (day < OOS[0] || day > OOS[1]) continue;
        traded += control.barTradedNotional[t];
        equitySum += control.equity[t];
        count += 1;
      }
      const turnover = traded / (equitySum / count) / (count / 365);
      oosSharpes.push(oosSharpe);
      isSharpes.push(isSharpe);
      turnovers.push(turnover);
      controlRows.push({
        cell: cell.id,
        seed,
        is_sharpe: isSharpe,
        oos_sharpe: oosSharpe,
        oos_total_return: oos.endEquity / oos.startEquity - 1,
        oos_annual_turnover: turnover,
      });
    }
    const invertedResult = run(
      xsMomentumStrategy(`${cell.id}#inverted`, { ...cell.config, invert: true }),
    );
    const sorted = [...oosSharpes].filter(Number.isFinite).sort((a, b) => a - b);
    const sortedTurnover = [...turnovers].sort((a, b) => a - b);
    const summary = {
      rank: percentileRank(outcome.oos.sharpe, oosSharpes),
      isRank: percentileRank(outcome.is.sharpe, isSharpes),
      median: sorted[Math.floor(sorted.length / 2)],
      p95: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)],
      medianTurnover: sortedTurnover[Math.floor(sortedTurnover.length / 2)],
      inverted: periodMetrics(invertedResult, OOS[0], OOS[1], BOOTSTRAP),
      invertedIs: periodMetrics(invertedResult, IS[0], IS[1], BOOTSTRAP),
    };
    controlSummary.set(cell.id, summary);
    controlSummaryRows.push({
      cell: cell.id,
      oos_sharpe: outcome.oos.sharpe,
      oos_turnover: outcome.oos.annualTurnover,
      random_median: summary.median,
      random_p95: summary.p95,
      random_median_turnover: summary.medianTurnover,
      oos_rank: summary.rank,
      is_rank: summary.isRank,
      inverted_oos_sharpe: summary.inverted.sharpe,
      inverted_oos_total: summary.inverted.totalReturn,
      inverted_is_sharpe: summary.invertedIs.sharpe,
    });
    log(`controls ${cell.id}: OOS rank ${summary.rank.toFixed(3)}`);
  }
  writeOutput(outDir, 'controls.csv', toCsv(controlRows));
  writeOutput(outDir, 'controls-summary.csv', toCsv(controlSummaryRows));

  // 3. Benchmarks (same weekly schedule) and the frozen trend candidate.
  const primaryConfig = primary.cell.config;
  const benchmarks: { id: string; result: BacktestResult }[] = [
    {
      id: 'BH-BTC-1x',
      result: run(buyAndHold('BH-BTC-1x', ['BTCUSDT'], 1, false)),
    },
    { id: 'EW-elegibles-1x', result: run(eligibleUniverseLong('EW-1x', primaryConfig)) },
    {
      id: 'IV-elegibles-VT20',
      result: run(eligibleUniverseLong('IV-VT20', primaryConfig, { volTargeted: true })),
    },
    {
      id: TREND_CANDIDATE,
      result: runBacktest({
        panel: panelAt(data, U12, DAY_MS),
        funding: data.funding,
        strategy: trendStrategy(TREND_CANDIDATE, TREND_RULES, false),
        costs: DEFAULT_COSTS,
        sizing: TREND_SIZING,
      }),
    },
  ];
  const benchmarkRows: Row[] = [];
  const benchmarkMetrics = new Map<string, { is: PeriodMetrics; oos: PeriodMetrics }>();
  for (const { id, result } of benchmarks) {
    const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
    const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
    benchmarkMetrics.set(id, { is, oos });
    benchmarkRows.push({ benchmark: id, period: 'IS', ...metricsRow(is) });
    benchmarkRows.push({ benchmark: id, period: 'OOS', ...metricsRow(oos) });
    for (const year of yearlyBreakdown(result)) yearlyRows.push({ series: id, ...year });
    for (const [month, ret] of monthlyReturns(result)) monthlyRows.push({ series: id, month, ret });
    log(`benchmark ${id}: OOS total ${(oos.totalReturn * 100).toFixed(1)} %`);
  }
  benchmarkRows.push({ benchmark: 'CASH', period: 'IS/OOS', total_return: 0, sharpe: 0 });
  writeOutput(outDir, 'benchmarks.csv', toCsv(benchmarkRows));
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));
  writeOutput(outDir, 'monthly.csv', toCsv(monthlyRows));

  // 4. Correlations with BTC and the trend candidate (daily and weekly; OOS and full).
  const btcDaily = dailyReturnMap(benchmarks[0].result);
  const trendDaily = dailyReturnMap(benchmarks[3].result);
  const correlationRows: Row[] = [];
  const correlations = new Map<string, Row>();
  for (const outcome of outcomes) {
    const daily = dailyReturnMap(outcome.result);
    const row: Record<string, number | string> = { cell: outcome.cell.id };
    for (const [label, from, to] of [
      ['oos', OOS[0], OOS[1]],
      ['full', DATA_FROM, DATA_TO],
    ] as const) {
      const pick = (m: Map<string, number>) =>
        new Map([...m].filter(([day]) => day >= from && day <= to));
      row[`${label}_daily_btc`] = correlation(pick(daily), pick(btcDaily));
      row[`${label}_daily_trend`] = correlation(pick(daily), pick(trendDaily));
      row[`${label}_weekly_btc`] = correlation(
        compound(daily, weekOf, from, to),
        compound(btcDaily, weekOf, from, to),
      );
      row[`${label}_weekly_trend`] = correlation(
        compound(daily, weekOf, from, to),
        compound(trendDaily, weekOf, from, to),
      );
    }
    const blend = mix(daily, trendDaily, OOS[0], OOS[1]);
    row.oos_mix50_sharpe = blend.sharpe;
    row.oos_mix50_sharpe_ci_low = blend.ci.low;
    row.oos_mix50_sharpe_ci_high = blend.ci.high;
    row.oos_mix50_total = blend.total;
    correlations.set(outcome.cell.id, row);
    correlationRows.push(row);
  }
  writeOutput(outDir, 'correlations.csv', toCsv(correlationRows));

  // 5. Cost sensitivity (all cells) and primary-cell sensitivities.
  const sensitivityRows: Row[] = [];
  const sensitivity = new Map<string, Map<string, PeriodMetrics>>();
  for (const outcome of outcomes) {
    const byScenario = new Map<string, PeriodMetrics>([['base', outcome.oos]]);
    for (const scenario of COST_SCENARIOS) {
      if (scenario.id === 'base') {
        sensitivityRows.push({
          cell: outcome.cell.id,
          scenario: 'base',
          period: 'OOS',
          ...metricsRow(outcome.oos),
        });
        continue;
      }
      const result = run(xsMomentumStrategy(outcome.cell.id, outcome.cell.config), {
        costs: scenario.costs,
      });
      const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
      byScenario.set(scenario.id, oos);
      sensitivityRows.push({
        cell: outcome.cell.id,
        scenario: scenario.id,
        period: 'OOS',
        ...metricsRow(oos),
      });
    }
    sensitivity.set(outcome.cell.id, byScenario);
  }
  writeOutput(outDir, 'sensitivity.csv', toCsv(sensitivityRows));
  log('cost sensitivity done');

  const variants: { id: string; label: string; result: BacktestResult }[] = [
    { id: 'base', label: 'Principal (base)', result: primary.result },
    {
      id: 'equal-weights',
      label: 'Pesos iguales',
      result: run(xsMomentumStrategy(PRIMARY, { ...primaryConfig, weighting: 'equal' })),
    },
    {
      id: 'skip-1d',
      label: 'Saltar el último día',
      result: run(xsMomentumStrategy(PRIMARY, { ...primaryConfig, skipDays: 1 })),
    },
    {
      id: 'band-0',
      label: 'Sin banda',
      result: run(xsMomentumStrategy(PRIMARY, primaryConfig), {
        sizing: { ...FIXED_SIZING, rebalanceBand: 0 },
      }),
    },
    {
      id: 'thursday',
      label: 'Rebalanceo el jueves',
      result: run(xsMomentumStrategy(PRIMARY, primaryConfig), { schedule: THURSDAY }),
    },
    {
      id: 'U12',
      label: 'Universo U12 (supervivientes)',
      result: run(xsMomentumStrategy(PRIMARY, primaryConfig), { on: panelU12 }),
    },
  ];
  const variantRows: Row[] = [];
  const variantMetrics = new Map<
    string,
    { label: string; is: PeriodMetrics; oos: PeriodMetrics }
  >();
  for (const variant of variants) {
    const is = periodMetrics(variant.result, IS[0], IS[1], BOOTSTRAP);
    const oos = periodMetrics(variant.result, OOS[0], OOS[1], BOOTSTRAP);
    variantMetrics.set(variant.id, { label: variant.label, is, oos });
    variantRows.push({ variant: variant.id, period: 'IS', ...metricsRow(is) });
    variantRows.push({ variant: variant.id, period: 'OOS', ...metricsRow(oos) });
  }
  writeOutput(outDir, 'primary-sensitivity.csv', toCsv(variantRows));
  log('primary sensitivities done');

  // 6. Criteria per cell.
  const sharpeVariance = (() => {
    const perDay = outcomes.map((o) => o.oos.sharpe / Math.sqrt(365)).filter(Number.isFinite);
    const m = mean(perDay);
    return perDay.reduce((acc, x) => acc + (x - m) ** 2, 0) / Math.max(1, perDay.length - 1);
  })();
  const sr0 = expectedMaxSharpe(cells.length, sharpeVariance);
  const criteriaRows: Row[] = [];
  const criteria = new Map<string, Record<string, boolean | number | string>>();
  for (const outcome of outcomes) {
    const { oos, is, cell } = outcome;
    const control = controlSummary.get(cell.id)!;
    const ret = periodReturns(dailyEquity(outcome.result), OOS[0], OOS[1]);
    const bonferroni = blockBootstrapCi(
      ret.returns.map((value, i) => ({ block: ret.days[i].slice(0, 7), value })),
      { iterations: 10_000, seed: 1, confidence: bonferroniConfidence },
    );
    const conc = concentration(outcome.result, outcome.monthly);
    const record = {
      C1: oos.meanReturnCi.low > 0,
      C1_bonferroni: bonferroni.low > 0,
      C2: control.rank >= 0.95,
      C3: oos.drawdown.maxDrawdown < 0.35,
      C4: Number.isFinite(oos.costShareOfGross) && oos.costShareOfGross < 0.3,
      C5: conc.pass,
      C6: is.sharpe > 0,
      positive_oos_years: conc.positiveYears,
      best_month: conc.bestMonth,
      best_month_return: conc.bestMonthReturn,
      oos_total_ex_best_month: conc.exBestTotal,
      bonferroni_low_ann: bonferroni.low * 365,
      dsr: probabilisticSharpe(ret.returns, sr0),
    };
    const all = record.C1 && record.C2 && record.C3 && record.C4 && record.C5 && record.C6;
    const allGrid =
      record.C1_bonferroni &&
      record.C2 &&
      record.C3 &&
      record.C4 &&
      record.C5 &&
      record.C6 &&
      record.dsr >= 0.95;
    criteria.set(cell.id, { ...record, all, allGrid });
    criteriaRows.push({
      cell: cell.id,
      ...record,
      all,
      all_grid: allGrid,
      control_rank: control.rank,
    });
  }
  writeOutput(outDir, 'criteria.csv', toCsv(criteriaRows));

  // 7. Summary markdown.
  const bySharpe = [...outcomes].sort((a, b) => a.oos.sharpe - b.oos.sharpe);
  const median = bySharpe[Math.floor((bySharpe.length - 1) / 2)];
  const medianHigh = bySharpe[Math.ceil((bySharpe.length - 1) / 2)];
  const best = bySharpe[bySharpe.length - 1];
  const lines: string[] = [];
  lines.push('# Momentum entre activos v1 — resumen generado', '');
  lines.push(
    `Celdas: ${cells.length}; semillas RANDOM por celda: ${seeds}; IC Bonferroni ${(bonferroniConfidence * 100).toFixed(2)} %. Principal: ${PRIMARY}. Mejor OOS: ${best.cell.id} (${num(best.oos.sharpe)}). Celdas medianas por Sharpe OOS: ${median.cell.id} (${num(median.oos.sharpe)}) y ${medianHigh.cell.id} (${num(medianHigh.oos.sharpe)}).`,
    '',
  );
  const eligibleCounts = primary.records.map((r) => r.eligible.length);
  const firstActive = primary.records.find((r) => r.long.length > 0);
  lines.push(
    `Elegibles por rebalanceo: mín ${Math.min(...eligibleCounts)}, mediana ${[...eligibleCounts].sort((a, b) => a - b)[Math.floor(eligibleCounts.length / 2)]}, máx ${Math.max(...eligibleCounts)}; primer rebalanceo con posiciones: ${firstActive ? new Date(primary.result.closeTimeMs[firstActive.index]).toISOString().slice(0, 10) : 'n/d'}.`,
    '',
  );
  const cellTable = (period: 'IS' | 'OOS') =>
    markdownTable(
      [
        'Celda',
        'Total',
        'CAGR',
        'Vol',
        'Sharpe [IC]',
        'Media anual % [IC]',
        'Max DD (días)',
        'Rotación/año',
        'Expos. bruta',
        'Costes/bruto',
        'Funding/bruto',
      ],
      outcomes.map((o) => {
        const m = period === 'IS' ? o.is : o.oos;
        return [
          `\`${o.cell.id}\``,
          pct(m.totalReturn),
          pct(m.cagr),
          pct(m.annualVol),
          ci(m.sharpe, m.sharpeCi.low, m.sharpeCi.high),
          ci(m.meanReturnCi.estimate * 100, m.meanReturnCi.low * 100, m.meanReturnCi.high * 100, 1),
          `${pct(m.drawdown.maxDrawdown)} (${m.drawdown.maxDurationDays})`,
          num(m.annualTurnover, 1),
          num(m.avgGrossExposure, 2),
          pct(m.costShareOfGross, 0),
          pct(m.costs.grossPnl > 0 ? m.costs.funding / m.costs.grossPnl : Number.NaN, 0),
        ];
      }),
    );
  lines.push('## Celdas IS (2020-01 → 2023-12)', '', cellTable('IS'), '');
  lines.push('## Celdas OOS (2024-01 → 2026-11)', '', cellTable('OOS'), '');
  lines.push('## Controles', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'Sharpe OOS',
        'RANDOM mediana / p95',
        'Rango OOS (IS)',
        'Rotación celda / RANDOM',
        'INVERTIDA Sharpe OOS (IS)',
        'INVERTIDA total OOS',
      ],
      outcomes.map((o) => {
        const c = controlSummary.get(o.cell.id)!;
        return [
          `\`${o.cell.id}\``,
          num(o.oos.sharpe),
          `${num(c.median)} / ${num(c.p95)}`,
          `${num(c.rank, 3)} (${num(c.isRank, 3)})`,
          `${num(o.oos.annualTurnover, 1)} / ${num(c.medianTurnover, 1)}`,
          `${num(c.inverted.sharpe)} (${num(c.invertedIs.sharpe)})`,
          pct(c.inverted.totalReturn),
        ];
      }),
    ),
    '',
  );
  lines.push('## Referencias', '');
  lines.push(
    markdownTable(
      ['Referencia', 'Periodo', 'Total', 'CAGR', 'Vol', 'Sharpe [IC]', 'Max DD'],
      [...benchmarkMetrics.entries()].flatMap(([id, m]) =>
        (['is', 'oos'] as const).map((k) => [
          id,
          k.toUpperCase(),
          pct(m[k].totalReturn),
          pct(m[k].cagr),
          pct(m[k].annualVol),
          ci(m[k].sharpe, m[k].sharpeCi.low, m[k].sharpeCi.high),
          pct(m[k].drawdown.maxDrawdown),
        ]),
      ),
    ),
    '',
  );
  lines.push('## Criterios (OOS)', '');
  const mark = (v: unknown) => (v ? 'sí' : 'no');
  lines.push(
    markdownTable(
      [
        'Celda',
        'C1',
        'C1 Bonf.',
        'C2',
        'C3',
        'C4',
        'C5 (años +, sin mejor mes)',
        'C6',
        'DSR',
        'Todos',
        'Rejilla',
      ],
      outcomes.map((o) => {
        const c = criteria.get(o.cell.id)!;
        return [
          `\`${o.cell.id}\``,
          mark(c.C1),
          mark(c.C1_bonferroni),
          mark(c.C2),
          mark(c.C3),
          mark(c.C4),
          `${mark(c.C5)} (${String(c.positive_oos_years)}/3, ${pct(c.oos_total_ex_best_month as number)})`,
          mark(c.C6),
          num(c.dsr as number, 3),
          mark(c.all),
          mark(c.allGrid),
        ];
      }),
    ),
    '',
  );
  lines.push(
    `Sharpe máximo esperado de ${cells.length} pruebas nulas (anualizado): ${num(sr0 * Math.sqrt(365))}.`,
    '',
  );
  lines.push('## Por año (rendimiento %)', '');
  const yearSeries = [PRIMARY, best.cell.id, median.cell.id, ...benchmarks.map((b) => b.id)].filter(
    (id, i, all) => all.indexOf(id) === i,
  );
  const yearly = new Map<string, Map<string, { ret: number; sharpe: number; dd: number }>>();
  for (const row of yearlyRows) {
    const series = String(row.series);
    if (!yearSeries.includes(series)) continue;
    const map = yearly.get(series) ?? new Map();
    map.set(String(row.year), {
      ret: Number(row.ret),
      sharpe: Number(row.sharpe),
      dd: Number(row.maxDrawdown),
    });
    yearly.set(series, map);
  }
  const years = ['2020', '2021', '2022', '2023', '2024', '2025', '2026'];
  lines.push(
    markdownTable(
      ['Año', ...yearSeries.map((s) => `\`${s}\``)],
      years.map((year) => [
        year,
        ...yearSeries.map((s) => {
          const y = yearly.get(s)?.get(year);
          return y ? `${num(y.ret * 100, 1)} (DD ${num(y.dd * 100, 0)})` : 'n/d';
        }),
      ]),
    ),
    '',
  );
  lines.push(`## Meses OOS de \`${PRIMARY}\` (rendimiento %)`, '');
  const oosMonths = [...primary.monthly.entries()].filter(
    ([month]) => month >= OOS[0].slice(0, 7) && month <= OOS[1].slice(0, 7),
  );
  lines.push(oosMonths.map(([month, r]) => `${month}: ${num(r * 100, 1)}`).join(' · '), '');
  const allMonths = [...primary.monthly.entries()].sort((a, b) => a[1] - b[1]);
  lines.push(
    `Peores meses (toda la muestra): ${allMonths
      .slice(0, 5)
      .map(([m, r]) => `${m} ${num(r * 100, 1)}`)
      .join(', ')}. Mejores: ${allMonths
      .slice(-5)
      .reverse()
      .map(([m, r]) => `${m} ${num(r * 100, 1)}`)
      .join(', ')}.`,
    '',
  );
  lines.push('## Sensibilidad a costes (OOS, Sharpe / total)', '');
  lines.push(
    markdownTable(
      ['Celda', ...COST_SCENARIOS.map((s) => s.id)],
      outcomes.map((o) => [
        `\`${o.cell.id}\``,
        ...COST_SCENARIOS.map((s) => {
          const m = sensitivity.get(o.cell.id)!.get(s.id)!;
          return `${num(m.sharpe)} / ${pct(m.totalReturn, 0)}`;
        }),
      ]),
    ),
    '',
  );
  lines.push(`## Sensibilidades de \`${PRIMARY}\``, '');
  lines.push(
    markdownTable(
      [
        'Variante',
        'IS Sharpe',
        'OOS total',
        'OOS Sharpe [IC]',
        'OOS media anual % [IC]',
        'OOS Max DD',
        'OOS costes/bruto',
      ],
      [...variantMetrics.values()].map((v) => [
        v.label,
        num(v.is.sharpe),
        pct(v.oos.totalReturn),
        ci(v.oos.sharpe, v.oos.sharpeCi.low, v.oos.sharpeCi.high),
        ci(
          v.oos.meanReturnCi.estimate * 100,
          v.oos.meanReturnCi.low * 100,
          v.oos.meanReturnCi.high * 100,
          1,
        ),
        pct(v.oos.drawdown.maxDrawdown),
        pct(v.oos.costShareOfGross, 0),
      ]),
    ),
    '',
  );
  lines.push(`## Correlaciones (con BTC 1× y con \`${TREND_CANDIDATE}\`)`, '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'OOS diaria BTC',
        'OOS diaria tendencia',
        'OOS semanal BTC',
        'OOS semanal tendencia',
        'Total diaria BTC',
        'Total diaria tendencia',
        'Mezcla 50/50 OOS Sharpe [IC]',
        'Mezcla total OOS',
      ],
      outcomes.map((o) => {
        const r = correlations.get(o.cell.id)!;
        return [
          `\`${o.cell.id}\``,
          num(Number(r.oos_daily_btc)),
          num(Number(r.oos_daily_trend)),
          num(Number(r.oos_weekly_btc)),
          num(Number(r.oos_weekly_trend)),
          num(Number(r.full_daily_btc)),
          num(Number(r.full_daily_trend)),
          ci(
            Number(r.oos_mix50_sharpe),
            Number(r.oos_mix50_sharpe_ci_low),
            Number(r.oos_mix50_sharpe_ci_high),
          ),
          pct(Number(r.oos_mix50_total)),
        ];
      }),
    ),
    '',
  );
  writeOutput(outDir, 'summary.md', `${lines.join('\n')}\n`);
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
