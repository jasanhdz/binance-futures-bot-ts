/**
 * research:backtest:trend-study — runs the pre-registered trend-following study v1
 * (docs/research/reports/2026-12-trend-following-v1.md) on cached public data and writes
 * CSVs plus a markdown summary. Offline: download the data first.
 */
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { blockBootstrapCi, expectedMaxSharpe, mean, probabilisticSharpe } from '../lib/stats';
import { DAY_MS, HOUR_MS, type Panel, selectSymbols } from './bars';
import {
  firstActiveIndex,
  percentileRank,
  randomControlStrategy,
  signFlipStrategy,
} from './controls';
import { barsPerDay, loadData, panelAt } from './data';
import {
  type BacktestResult,
  type CostConfig,
  type SizingConfig,
  type Strategy,
  DEFAULT_COSTS,
  runBacktest,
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
import { walkForwardSelect, walkForwardSplits } from './walkforward';

const HELP = `
Usage: npm run research:backtest:trend-study -- [options]

Runs the pre-registered trend-following study v1 (26 configurations × U12/U2, random and
sign-flip controls, buy-and-hold benchmarks, cost/funding sensitivity, walk-forward,
deflated Sharpe) on cached public data (1h monthly klines + fundingRate). Offline.

Download first:
  S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
  npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30

Options:
  --cache-dir <dir>     public data cache (default research/data/cache/binance-public)
  --out-dir <dir>       outputs (default research/data/cache/reports/trend-v1)
  --seeds-1d <n>        random-control seeds per 1d configuration (default 200, pre-registered)
  --seeds-4h <n>        random-control seeds per 4h configuration (default 100, pre-registered)
  --only-1d             skip the 4h configurations (smoke runs)
  --help                show this help

Outputs: cells.csv, criteria.csv, controls.csv, yearly.csv, sensitivity.csv,
benchmarks.csv, walkforward.csv, coverage.csv, equity-*.csv, trades-*.csv, summary.md.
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
const PRIMARY = 'ens-1d-LS';
const BOOTSTRAP = { iterations: 2000, seed: 1 };

type IntervalId = '1d' | '4h';
const INTERVALS: Record<IntervalId, number> = { '1d': DAY_MS, '4h': 4 * HOUR_MS };

/** Rules with lengths in days; converted to bars of the cell's interval. */
const RULES: readonly { id: string; build: (bpd: number) => TrendRule }[] = [
  { id: 'tsmom20', build: (b) => ({ kind: 'tsmom', lookback: 20 * b }) },
  { id: 'tsmom60', build: (b) => ({ kind: 'tsmom', lookback: 60 * b }) },
  { id: 'tsmom120', build: (b) => ({ kind: 'tsmom', lookback: 120 * b }) },
  { id: 'don20-10', build: (b) => ({ kind: 'donchian', entry: 20 * b, exit: 10 * b }) },
  { id: 'don55-20', build: (b) => ({ kind: 'donchian', entry: 55 * b, exit: 20 * b }) },
  { id: 'ema20-100', build: (b) => ({ kind: 'ema', fast: 20 * b, slow: 100 * b }) },
];

interface Cell {
  readonly id: string;
  readonly interval: IntervalId;
  readonly longOnly: boolean;
  readonly rules: readonly TrendRule[];
}

function studyCells(only1d: boolean): Cell[] {
  const cells: Cell[] = [];
  for (const interval of only1d ? (['1d'] as const) : (['1d', '4h'] as const)) {
    const bpd = barsPerDay(INTERVALS[interval]);
    for (const rule of RULES) {
      for (const longOnly of [false, true]) {
        cells.push({
          id: `${rule.id}-${interval}-${longOnly ? 'LO' : 'LS'}`,
          interval,
          longOnly,
          rules: [rule.build(bpd)],
        });
      }
    }
  }
  for (const longOnly of [false, true]) {
    cells.push({
      id: `ens-1d-${longOnly ? 'LO' : 'LS'}`,
      interval: '1d',
      longOnly,
      rules: RULES.map((rule) => rule.build(1)),
    });
  }
  return cells;
}

function sizingFor(intervalMs: number): Partial<SizingConfig> {
  const bpd = barsPerDay(intervalMs);
  return {
    mode: 'volTarget',
    targetVol: 0.2,
    volLookbackBars: 60 * bpd,
    covarianceEveryBars: bpd,
    portfolioScaling: true,
    maxGrossLeverage: 2,
    rebalanceBand: 0.25,
  };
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

function oosReturns(result: BacktestResult): {
  days: readonly string[];
  returns: readonly number[];
} {
  return periodReturns(dailyEquity(result), OOS[0], OOS[1]);
}

interface CellOutcome {
  readonly cell: Cell;
  readonly universe: string;
  readonly result: BacktestResult;
  readonly is: PeriodMetrics;
  readonly oos: PeriodMetrics;
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir = optionValue(argv, '--out-dir') ?? `${__dirname}/../data/cache/reports/trend-v1`;
  const seeds: Record<IntervalId, number> = {
    '1d': Number(optionValue(argv, '--seeds-1d') ?? '200'),
    '4h': Number(optionValue(argv, '--seeds-4h') ?? '100'),
  };
  const only1d = argv.includes('--only-1d');
  const cells = studyCells(only1d);
  const bonferroniConfidence = 1 - 0.05 / cells.length;

  log(`loading data from ${cacheDir}`);
  const data = loadData(cacheDir, U12, DATA_FROM, DATA_TO);
  writeOutput(outDir, 'coverage.csv', toCsv(data.coverage.map((c) => ({ ...c }))));
  for (const c of data.coverage) {
    log(
      `${c.symbol}: ${c.firstDay} → ${c.lastDay}, ${c.hourlyBars} h, ${c.missingHours} missing h, ${c.fundingEvents} funding`,
    );
  }
  const panels: Record<string, Record<IntervalId, Panel>> = {
    U12: {} as Record<IntervalId, Panel>,
    U2: {} as Record<IntervalId, Panel>,
  };
  for (const interval of only1d ? (['1d'] as const) : (['1d', '4h'] as const)) {
    panels.U12[interval] = panelAt(data, U12, INTERVALS[interval]);
    panels.U2[interval] = selectSymbols(panels.U12[interval], U2);
  }

  const run = (
    strategy: Strategy,
    panel: Panel,
    costs: Partial<CostConfig> = {},
    sizing?: Partial<SizingConfig>,
  ) =>
    runBacktest({
      panel,
      funding: data.funding,
      strategy,
      costs: { ...DEFAULT_COSTS, ...costs },
      sizing: sizing ?? sizingFor(panel.intervalMs),
    });

  // 1. All cells, both universes, base costs.
  const outcomes: CellOutcome[] = [];
  const cellRows: Row[] = [];
  const yearlyRows: Row[] = [];
  for (const universe of ['U12', 'U2']) {
    for (const cell of cells) {
      const panel = panels[universe][cell.interval];
      const result = run(trendStrategy(cell.id, cell.rules, cell.longOnly), panel);
      const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
      const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
      outcomes.push({ cell, universe, result, is, oos });
      cellRows.push({ universe, cell: cell.id, period: 'IS', ...metricsRow(is) });
      cellRows.push({ universe, cell: cell.id, period: 'OOS', ...metricsRow(oos) });
      for (const year of yearlyBreakdown(result))
        yearlyRows.push({ universe, cell: cell.id, ...year });
      log(
        `${universe} ${cell.id}: IS Sharpe ${is.sharpe.toFixed(2)}, OOS Sharpe ${oos.sharpe.toFixed(2)}`,
      );
    }
  }
  writeOutput(outDir, 'cells.csv', toCsv(cellRows));
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));
  const u12 = outcomes.filter((o) => o.universe === 'U12');
  const u2 = new Map(outcomes.filter((o) => o.universe === 'U2').map((o) => [o.cell.id, o]));
  const primary = u12.find((o) => o.cell.id === PRIMARY);
  if (primary) {
    writeOutput(outDir, `equity-${PRIMARY}.csv`, equityCsv(primary.result));
    writeOutput(outDir, `trades-${PRIMARY}.csv`, tradesCsv(primary.result));
  }

  // 2. Controls on U12: random seeds and sign flip.
  const controlRows: Row[] = [];
  const controlSummary = new Map<
    string,
    {
      rank: number;
      median: number;
      p95: number;
      isRank: number;
      flip: PeriodMetrics;
      flipIs: PeriodMetrics;
    }
  >();
  for (const outcome of u12) {
    const { cell, result } = outcome;
    const panel = panels.U12[cell.interval];
    const first = firstActiveIndex(result.signals);
    const oosSharpes: number[] = [];
    const isSharpes: number[] = [];
    for (let seed = 1; seed <= seeds[cell.interval]; seed += 1) {
      const control = run(
        randomControlStrategy(cell.id, result.signals, first, seed, cell.longOnly),
        panel,
      );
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
    const flipResult = run(signFlipStrategy(cell.id, result.signals), panel);
    const sorted = [...oosSharpes].filter(Number.isFinite).sort((a, b) => a - b);
    controlSummary.set(cell.id, {
      rank: percentileRank(outcome.oos.sharpe, oosSharpes),
      isRank: percentileRank(outcome.is.sharpe, isSharpes),
      median: sorted[Math.floor(sorted.length / 2)],
      p95: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)],
      flip: periodMetrics(flipResult, OOS[0], OOS[1], BOOTSTRAP),
      flipIs: periodMetrics(flipResult, IS[0], IS[1], BOOTSTRAP),
    });
    log(`controls ${cell.id}: OOS rank ${controlSummary.get(cell.id)!.rank.toFixed(3)}`);
  }
  writeOutput(outDir, 'controls.csv', toCsv(controlRows));

  // 3. Benchmarks on the U12 1d panel.
  const daily = panels.U12['1d'];
  const fixed: Partial<SizingConfig> = { mode: 'fixed', maxGrossLeverage: 2, rebalanceBand: 0.25 };
  const benchmarks: { id: string; result: BacktestResult }[] = [
    {
      id: 'BH-BTC-1x',
      result: run(buyAndHold('BH-BTC-1x', ['BTCUSDT'], 1, false), daily, {}, fixed),
    },
    { id: 'BH-EW-U12-1x', result: run(buyAndHold('BH-EW-U12-1x', U12), daily, {}, fixed) },
    { id: 'BH-BTC-VT20', result: run(buyAndHold('BH-BTC-VT20', ['BTCUSDT'], 1, false), daily) },
    { id: 'BH-U12-VT20', result: run(buyAndHold('BH-U12-VT20', U12, 1, false), daily) },
    { id: 'BH-ETH-BTC-EW-1x', result: run(buyAndHold('BH-U2-1x', U2), daily, {}, fixed) },
  ];
  const benchmarkRows: Row[] = [];
  const benchmarkMetrics = new Map<string, { is: PeriodMetrics; oos: PeriodMetrics }>();
  for (const { id, result } of benchmarks) {
    const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
    const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
    benchmarkMetrics.set(id, { is, oos });
    benchmarkRows.push({ benchmark: id, period: 'IS', ...metricsRow(is) });
    benchmarkRows.push({ benchmark: id, period: 'OOS', ...metricsRow(oos) });
    for (const year of yearlyBreakdown(result))
      yearlyRows.push({ universe: 'U12', cell: id, ...year });
  }
  benchmarkRows.push({
    benchmark: 'CASH',
    period: 'IS/OOS',
    total_return: 0,
    sharpe: 0,
    max_drawdown: 0,
  });
  writeOutput(outDir, 'benchmarks.csv', toCsv(benchmarkRows));
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));

  // 4. Cost and funding sensitivity on U12.
  const sensitivityRows: Row[] = [];
  const sensitivity = new Map<string, Map<string, PeriodMetrics>>();
  for (const outcome of u12) {
    const byScenario = new Map<string, PeriodMetrics>([['base', outcome.oos]]);
    for (const scenario of COST_SCENARIOS) {
      if (scenario.id === 'base') {
        sensitivityRows.push({
          cell: outcome.cell.id,
          scenario: 'base',
          period: 'OOS',
          ...metricsRow(outcome.oos),
        });
        sensitivityRows.push({
          cell: outcome.cell.id,
          scenario: 'base',
          period: 'IS',
          ...metricsRow(outcome.is),
        });
        continue;
      }
      const result = run(
        trendStrategy(outcome.cell.id, outcome.cell.rules, outcome.cell.longOnly),
        panels.U12[outcome.cell.interval],
        scenario.costs,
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

  // 5. Walk-forward over the 12 single-rule 1d cells (U12).
  const candidates = u12
    .filter((o) => o.cell.interval === '1d' && !o.cell.id.startsWith('ens'))
    .map((o) => ({ id: o.cell.id, daily: dailyReturnMap(o.result) }));
  const splits = walkForwardSplits({
    fromMonth: '2020-01',
    toMonth: '2026-11',
    trainMonths: 24,
    testMonths: 6,
    anchored: true,
  });
  const walk = walkForwardSelect(candidates, splits, annualizedSharpe);
  const walkCi = blockBootstrapCi(
    walk.returns.map((value, i) => ({ block: walk.days[i].slice(0, 7), value })),
    { ...BOOTSTRAP, statistic: annualizedSharpe },
  );
  const walkTotal = walk.returns.reduce((acc, r) => acc * (1 + r), 1) - 1;
  writeOutput(
    outDir,
    'walkforward.csv',
    toCsv(
      walk.steps.map((s) => ({
        ...s.split,
        selected: s.selected,
        train_sharpe: s.trainScore,
        test_days: s.testDays,
      })),
    ),
  );

  // 6. Criteria per U12 configuration.
  const sharpeVariance = (() => {
    const perDay = u12.map((o) => o.oos.sharpe / Math.sqrt(365)).filter(Number.isFinite);
    const m = mean(perDay);
    return perDay.reduce((acc, x) => acc + (x - m) ** 2, 0) / Math.max(1, perDay.length - 1);
  })();
  const sr0 = expectedMaxSharpe(cells.length, sharpeVariance);
  const criteriaRows: Row[] = [];
  const criteria = new Map<string, Record<string, boolean | number>>();
  for (const outcome of u12) {
    const { oos, is, cell } = outcome;
    const control = controlSummary.get(cell.id)!;
    const subset = u2.get(cell.id)!;
    const ret = oosReturns(outcome.result);
    const bonferroni = blockBootstrapCi(
      ret.returns.map((value, i) => ({ block: ret.days[i].slice(0, 7), value })),
      { iterations: 10_000, seed: 1, confidence: bonferroniConfidence },
    );
    const record = {
      C1: oos.meanReturnCi.low > 0,
      C1_bonferroni: bonferroni.low > 0,
      C2: control.rank >= 0.95,
      C3: oos.drawdown.maxDrawdown < 0.35,
      C4: subset.oos.totalReturn > 0,
      C5: Number.isFinite(oos.costShareOfGross) && oos.costShareOfGross < 0.3,
      C6: is.sharpe > 0,
      bonferroni_low_ann: bonferroni.low * 365,
      dsr: probabilisticSharpe(ret.returns, sr0),
    };
    const all = record.C1 && record.C2 && record.C3 && record.C4 && record.C5 && record.C6;
    const allBonferroni =
      record.C1_bonferroni && record.C2 && record.C3 && record.C4 && record.C5 && record.C6;
    criteria.set(cell.id, { ...record, all, allBonferroni });
    criteriaRows.push({
      cell: cell.id,
      ...record,
      all,
      all_bonferroni: allBonferroni,
      control_rank: control.rank,
    });
  }
  writeOutput(outDir, 'criteria.csv', toCsv(criteriaRows));

  // 7. Summary markdown.
  const lines: string[] = [];
  lines.push(`# Trend-following v1 — resumen generado`, '');
  lines.push(
    `Configuraciones: ${cells.length}; semillas RANDOM: 1d ${seeds['1d']}, 4h ${seeds['4h']}; IC Bonferroni ${(bonferroniConfidence * 100).toFixed(2)} %.`,
    '',
  );
  const cellTable = (period: 'IS' | 'OOS', universe: string) => {
    const rows = outcomes
      .filter((o) => o.universe === universe)
      .map((o) => {
        const m = period === 'IS' ? o.is : o.oos;
        return [
          o.cell.id,
          pct(m.totalReturn),
          pct(m.cagr),
          pct(m.annualVol),
          ci(m.sharpe, m.sharpeCi.low, m.sharpeCi.high),
          ci(m.meanReturnCi.estimate * 100, m.meanReturnCi.low * 100, m.meanReturnCi.high * 100, 1),
          pct(m.drawdown.maxDrawdown),
          String(m.drawdown.maxDurationDays),
          num(m.calmar),
          num(m.annualTurnover, 1),
          pct(m.costShareOfGross, 0),
          String(m.trades.trades),
          pct(m.trades.hitRate, 0),
        ];
      });
    return markdownTable(
      [
        'Celda',
        'Total',
        'CAGR',
        'Vol',
        'Sharpe [IC]',
        'Media anual % [IC]',
        'Max DD',
        'Dur. DD (d)',
        'Calmar',
        'Rotación',
        'Costes/bruto',
        'Ops',
        'Acierto',
      ],
      rows,
    );
  };
  for (const universe of ['U12', 'U2']) {
    for (const period of ['IS', 'OOS'] as const) {
      lines.push(`## ${universe} ${period}`, '', cellTable(period, universe), '');
    }
  }
  lines.push('## Controles (U12)', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'Sharpe OOS',
        'RANDOM mediana',
        'RANDOM p95',
        'Rango OOS',
        'Rango IS',
        'SIGN_FLIP Sharpe OOS',
        'SIGN_FLIP Sharpe IS',
      ],
      u12.map((o) => {
        const c = controlSummary.get(o.cell.id)!;
        return [
          o.cell.id,
          num(o.oos.sharpe),
          num(c.median),
          num(c.p95),
          num(c.rank, 3),
          num(c.isRank, 3),
          num(c.flip.sharpe),
          num(c.flipIs.sharpe),
        ];
      }),
    ),
    '',
  );
  lines.push('## Referencias', '');
  lines.push(
    markdownTable(
      ['Referencia', 'Periodo', 'Total', 'CAGR', 'Vol', 'Sharpe [IC]', 'Max DD', 'Funding/bruto'],
      [...benchmarkMetrics.entries()].flatMap(([id, m]) =>
        (['is', 'oos'] as const).map((k) => [
          id,
          k.toUpperCase(),
          pct(m[k].totalReturn),
          pct(m[k].cagr),
          pct(m[k].annualVol),
          ci(m[k].sharpe, m[k].sharpeCi.low, m[k].sharpeCi.high),
          pct(m[k].drawdown.maxDrawdown),
          pct(m[k].costs.grossPnl !== 0 ? m[k].costs.funding / m[k].costs.grossPnl : Number.NaN, 0),
        ]),
      ),
    ),
    '',
  );
  lines.push('## Criterios (U12, OOS)', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'C1',
        'C1 Bonf.',
        'C2',
        'C3',
        'C4 (U2 total)',
        'C5',
        'C6',
        'Todos',
        'Todos (Bonf.)',
        'DSR',
      ],
      u12.map((o) => {
        const c = criteria.get(o.cell.id)!;
        const mark = (v: boolean | number) => (v ? 'sí' : 'no');
        return [
          o.cell.id,
          mark(c.C1),
          mark(c.C1_bonferroni),
          mark(c.C2),
          mark(c.C3),
          `${mark(c.C4)} (${pct(u2.get(o.cell.id)!.oos.totalReturn)})`,
          mark(c.C5),
          mark(c.C6),
          mark(c.all),
          mark(c.allBonferroni),
          num(c.dsr as number, 3),
        ];
      }),
    ),
    '',
  );
  lines.push(
    `Sharpe máximo esperado de ${cells.length} pruebas nulas (anualizado): ${num(sr0 * Math.sqrt(365))}.`,
    '',
  );
  lines.push('## Sensibilidad (U12, OOS, Sharpe / total)', '');
  lines.push(
    markdownTable(
      ['Celda', ...COST_SCENARIOS.map((s) => s.id)],
      u12.map((o) => [
        o.cell.id,
        ...COST_SCENARIOS.map((s) => {
          const m = sensitivity.get(o.cell.id)!.get(s.id)!;
          return `${num(m.sharpe)} / ${pct(m.totalReturn, 0)}`;
        }),
      ]),
    ),
    '',
  );
  lines.push('## Walk-forward (anclado, 24 m train, 6 m test, 12 celdas 1d)', '');
  lines.push(
    markdownTable(
      ['Test', 'Seleccionada', 'Sharpe train', 'Días'],
      walk.steps.map((s) => [
        `${s.split.testFrom} → ${s.split.testTo}`,
        s.selected,
        num(s.trainScore),
        String(s.testDays),
      ]),
    ),
    '',
  );
  lines.push(
    `OOS concatenado: Sharpe ${ci(walkCi.estimate, walkCi.low, walkCi.high)}, total ${pct(walkTotal)} (${walk.returns.length} días).`,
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
