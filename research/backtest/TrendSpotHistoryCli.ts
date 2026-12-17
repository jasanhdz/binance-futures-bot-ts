/**
 * research:backtest:trend-spot-history — pre-registered test of the frozen trend candidate
 * `ens-1d-LS` on Binance spot history 2017-08 → 2019-12 and pooled with the v1
 * out-of-sample period (docs/research/reports/2026-12-trend-spot-history-v1.md).
 * Offline: download the data first.
 */
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import type { FundingEvent } from '../lib/costs';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { type Bar, DAY_MS, HOUR_MS, type Panel, loadHourlyKlines, selectSymbols } from './bars';
import {
  firstActiveIndex,
  percentileRank,
  randomControlStrategy,
  signFlipStrategy,
} from './controls';
import { type LoadedData, loadData, panelAt } from './data';
import {
  type BacktestResult,
  type CostConfig,
  type SizingConfig,
  type Strategy,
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
  type PooledTest,
  type ReturnSegment,
  constantFundingEvents,
  pooledReturnTest,
} from './pooled';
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
import { buyAndHold, trendStrategy } from './strategies';
import { ENS_1D_LO, ENS_1D_LS, type TrendCandidate, candidateFingerprint } from './trendCandidate';

const HELP = `
Usage: npm run research:backtest:trend-spot-history -- [options]

Runs the pre-registered test of the frozen trend candidate ens-1d-LS (unchanged from the
trend-following v1 study) on Binance SPOT 1h klines 2017-08 → 2019-12 (evaluated window
2017-10-18 → 2019-12-31), universes BTC+ETH (primary) and the v1 symbols available on spot
(point in time), funding treatments (i) zero and (ii) 10 %/yr synthetic (decisive), random
and sign-flip controls, buy-and-hold, cost sensitivity, and the pooled month-block test
with the v1 out-of-sample period (2024-01 → 2026-11, perpetuals with real funding). Offline.

Download first:
  S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
  npm run research:data:download -- --kind klines --market spot --interval 1h --monthly --symbols $S --from 2017-08-01 --to 2019-12-31
  npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30

Options:
  --cache-dir <dir>   public data cache (default research/data/cache/binance-public)
  --out-dir <dir>     outputs (default research/data/cache/reports/trend-spot-history-v1)
  --seeds <n>         random-control seeds per universe and treatment (default 200, pre-registered)
  --help              show this help

Outputs: coverage.csv, cells.csv, yearly.csv, controls.csv, benchmarks.csv,
sensitivity.csv, criteria.csv, pooled.csv, perps-check.csv, equity-*.csv, trades-*.csv,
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
const U2 = ['BTCUSDT', 'ETHUSDT'];
const SPOT_FROM = '2017-08-01';
const SPOT_TO = '2019-12-31';
const W: readonly [string, string] = ['2017-10-18', '2019-12-31'];
const PERP_FROM = '2020-01-01';
const PERP_TO = '2026-11-30';
const IS: readonly [string, string] = ['2020-01-01', '2023-12-31'];
const OOS: readonly [string, string] = ['2024-01-01', '2026-11-30'];
const BOOTSTRAP = { iterations: 2000, seed: 1 };
const ASSUMED_FUNDING = 0.1;
/** Fingerprints pinned in the pre-registration (also in trendCandidate.test.ts). */
const PINNED = { 'ens-1d-LS': 'f6ae7b1b09934df4', 'ens-1d-LO': 'a754813199ae3630' };

type Treatment = 'i' | 'ii';
type UniverseId = 'U2-spot' | 'U12-spot';

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`);
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

interface SpotCoverage extends Row {
  symbol: string;
  first_hour: string;
  last_hour: string;
  hourly_bars: number;
  missing_hours: number;
  gaps: number;
  longest_gap_hours: number;
  longest_gap_start: string;
  zero_volume_hours: number;
  daily_bars: number;
}

function spotCoverage(symbol: string, bars: readonly Bar[], dailyBars: number): SpotCoverage {
  let gaps = 0;
  let longest = 0;
  let longestStart = '';
  let zeroVolume = 0;
  for (let i = 0; i < bars.length; i += 1) {
    if (bars[i].volume === 0) zeroVolume += 1;
    if (i === 0) continue;
    const missing = Math.round((bars[i].openTimeMs - bars[i - 1].openTimeMs) / HOUR_MS) - 1;
    if (missing > 0) {
      gaps += 1;
      if (missing > longest) {
        longest = missing;
        longestStart = new Date(bars[i - 1].openTimeMs + HOUR_MS).toISOString().slice(0, 16);
      }
    }
  }
  const first = bars[0]?.openTimeMs;
  const last = bars[bars.length - 1]?.openTimeMs;
  return {
    symbol,
    first_hour: first === undefined ? '' : new Date(first).toISOString().slice(0, 16),
    last_hour: last === undefined ? '' : new Date(last).toISOString().slice(0, 16),
    hourly_bars: bars.length,
    missing_hours: first === undefined ? 0 : Math.round((last - first) / HOUR_MS) + 1 - bars.length,
    gaps,
    longest_gap_hours: longest,
    longest_gap_start: longestStart,
    zero_volume_hours: zeroVolume,
    daily_bars: dailyBars,
  };
}

interface Outcome {
  readonly result: BacktestResult;
  readonly w: PeriodMetrics;
}

interface ControlSummary {
  readonly rank: number;
  readonly median: number;
  readonly p95: number;
  readonly flip: PeriodMetrics;
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir =
    optionValue(argv, '--out-dir') ?? `${__dirname}/../data/cache/reports/trend-spot-history-v1`;
  const seeds = Number(optionValue(argv, '--seeds') ?? '200');

  for (const candidate of [ENS_1D_LS, ENS_1D_LO]) {
    const fingerprint = candidateFingerprint(candidate);
    if (fingerprint !== PINNED[candidate.id as keyof typeof PINNED]) {
      throw new Error(
        `${candidate.id} fingerprint ${fingerprint} differs from the pre-registration`,
      );
    }
  }
  log(`candidate fingerprints match the pre-registration`);

  // 1. Spot data, coverage and panels.
  const hourly: Record<string, Bar[]> = {};
  const coverage: SpotCoverage[] = [];
  for (const symbol of U12)
    hourly[symbol] = loadHourlyKlines(cacheDir, symbol, SPOT_FROM, SPOT_TO, 'spot');
  const spotData: LoadedData = { hourly, funding: {}, coverage: [] };
  const listed = U12.filter((symbol) => hourly[symbol].length > 0);
  const fullPanel = panelAt(spotData, listed, DAY_MS);
  for (const symbol of U12) {
    const series = fullPanel.series[symbol];
    const dailyBars = series ? fullPanel.openTimeMs.length - series.firstIndex : 0;
    coverage.push(spotCoverage(symbol, hourly[symbol], dailyBars));
  }
  writeOutput(outDir, 'coverage.csv', toCsv(coverage));
  for (const c of coverage) {
    log(
      `${c.symbol}: ${c.first_hour || '—'} → ${c.last_hour || '—'}, ${c.hourly_bars} h, ${c.missing_hours} missing (${c.gaps} gaps, longest ${c.longest_gap_hours} h from ${c.longest_gap_start || '—'}), ${c.zero_volume_hours} zero-volume h`,
    );
  }
  const panels: Record<UniverseId, Panel> = {
    'U2-spot': selectSymbols(fullPanel, U2),
    'U12-spot': fullPanel,
  };
  const btc = fullPanel.series.BTCUSDT;
  const firstPositionDay = day(
    fullPanel.openTimeMs[btc.firstIndex + ENS_1D_LS.sizing.volLookbackBars + 1],
  );
  log(`first possible position day: ${firstPositionDay} (pre-registered ${W[0]})`);
  if (firstPositionDay !== W[0])
    log(`WARNING: first position day differs from the pre-registration`);

  const spotEndMs = Date.parse(`${SPOT_TO}T00:00:00Z`) + DAY_MS;
  const syntheticFunding = (annualRate: number): Record<string, FundingEvent[]> => {
    const out: Record<string, FundingEvent[]> = {};
    for (const symbol of listed) {
      out[symbol] = constantFundingEvents(fullPanel.openTimeMs[0], spotEndMs, annualRate);
    }
    return out;
  };
  const funding: Record<Treatment, Record<string, FundingEvent[]>> = {
    i: {},
    ii: syntheticFunding(ASSUMED_FUNDING),
  };

  const run = (
    strategy: Strategy,
    panel: Panel,
    fundingEvents: Readonly<Record<string, readonly FundingEvent[]>>,
    candidate: TrendCandidate,
    costs: Partial<CostConfig> = {},
    sizing?: Partial<SizingConfig>,
  ): BacktestResult =>
    runBacktest({
      panel,
      funding: fundingEvents,
      strategy,
      costs: { ...candidate.costs, ...costs },
      sizing: sizing ?? candidate.sizing,
    });
  const runCandidate = (
    candidate: TrendCandidate,
    panel: Panel,
    fundingEvents: Readonly<Record<string, readonly FundingEvent[]>>,
    costs: Partial<CostConfig> = {},
  ) =>
    run(
      trendStrategy(candidate.id, candidate.rules, candidate.longOnly),
      panel,
      fundingEvents,
      candidate,
      costs,
    );

  // 2. Candidate (LS) and long-only variant on both universes and treatments.
  const universes: UniverseId[] = ['U2-spot', 'U12-spot'];
  const treatments: Treatment[] = ['i', 'ii'];
  const key = (c: TrendCandidate, u: UniverseId, t: Treatment) => `${c.id}|${u}|${t}`;
  const outcomes = new Map<string, Outcome>();
  const cellRows: Row[] = [];
  const yearlyRows: Row[] = [];
  for (const candidate of [ENS_1D_LS, ENS_1D_LO]) {
    for (const universe of universes) {
      for (const treatment of treatments) {
        const result = runCandidate(candidate, panels[universe], funding[treatment]);
        const w = periodMetrics(result, W[0], W[1], BOOTSTRAP);
        outcomes.set(key(candidate, universe, treatment), { result, w });
        cellRows.push({
          cell: candidate.id,
          universe,
          funding_treatment: treatment,
          period: 'W',
          ...metricsRow(w),
        });
        for (const year of yearlyBreakdown(result)) {
          if (year.year < '2017') continue;
          yearlyRows.push({ cell: candidate.id, universe, funding_treatment: treatment, ...year });
        }
        log(
          `${candidate.id} ${universe} (${treatment}): Sharpe ${w.sharpe.toFixed(2)}, total ${(w.totalReturn * 100).toFixed(1)} %`,
        );
      }
    }
  }
  // 2017 row restricted to W (the yearly helper starts at the first data day).
  for (const candidate of [ENS_1D_LS, ENS_1D_LO]) {
    for (const universe of universes) {
      for (const treatment of treatments) {
        const m = periodMetrics(
          outcomes.get(key(candidate, universe, treatment))!.result,
          W[0],
          '2017-12-31',
          BOOTSTRAP,
        );
        yearlyRows.push({
          cell: candidate.id,
          universe,
          funding_treatment: treatment,
          year: '2017W',
          ret: m.totalReturn,
          vol: m.annualVol,
          sharpe: m.sharpe,
          maxDrawdown: m.drawdown.maxDrawdown,
        });
      }
    }
  }
  writeOutput(outDir, 'cells.csv', toCsv(cellRows));
  for (const universe of universes) {
    const primary = outcomes.get(key(ENS_1D_LS, universe, 'ii'))!;
    writeOutput(outDir, `equity-ens-1d-LS-${universe}-ii.csv`, equityCsv(primary.result));
    writeOutput(outDir, `trades-ens-1d-LS-${universe}-ii.csv`, tradesCsv(primary.result));
  }

  // 3. Controls: random seeds and sign flip, per candidate, universe and treatment.
  const controlRows: Row[] = [];
  const controls = new Map<string, ControlSummary>();
  for (const candidate of [ENS_1D_LS, ENS_1D_LO]) {
    for (const universe of universes) {
      for (const treatment of treatments) {
        const outcome = outcomes.get(key(candidate, universe, treatment))!;
        const first = firstActiveIndex(outcome.result.signals);
        const sharpes: number[] = [];
        for (let seed = 1; seed <= seeds; seed += 1) {
          const control = run(
            randomControlStrategy(
              candidate.id,
              outcome.result.signals,
              first,
              seed,
              candidate.longOnly,
            ),
            panels[universe],
            funding[treatment],
            candidate,
          );
          const ret = periodReturns(dailyEquity(control), W[0], W[1]);
          const sharpe = annualizedSharpe(ret.returns);
          sharpes.push(sharpe);
          controlRows.push({
            cell: candidate.id,
            universe,
            funding_treatment: treatment,
            seed,
            sharpe,
            total_return: ret.endEquity / ret.startEquity - 1,
          });
        }
        const flip = run(
          signFlipStrategy(candidate.id, outcome.result.signals),
          panels[universe],
          funding[treatment],
          candidate,
        );
        const sorted = sharpes.filter(Number.isFinite).sort((a, b) => a - b);
        controls.set(key(candidate, universe, treatment), {
          rank: percentileRank(outcome.w.sharpe, sharpes),
          median: sorted[Math.floor(sorted.length / 2)],
          p95: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)],
          flip: periodMetrics(flip, W[0], W[1], BOOTSTRAP),
        });
        log(
          `controls ${candidate.id} ${universe} (${treatment}): rank ${controls.get(key(candidate, universe, treatment))!.rank.toFixed(3)}`,
        );
      }
    }
  }
  writeOutput(outDir, 'controls.csv', toCsv(controlRows));

  // 4. Benchmarks per universe and treatment.
  const fixed: Partial<SizingConfig> = { mode: 'fixed', maxGrossLeverage: 2, rebalanceBand: 0.25 };
  const benchmarkRows: Row[] = [];
  const benchmarks = new Map<string, PeriodMetrics>();
  for (const universe of universes) {
    const members = panels[universe].symbols;
    for (const treatment of treatments) {
      const defs: { id: string; strategy: Strategy; sizing?: Partial<SizingConfig> }[] = [
        {
          id: 'BH-BTC-1x',
          strategy: buyAndHold('BH-BTC-1x', ['BTCUSDT'], 1, false),
          sizing: fixed,
        },
        { id: 'BH-EW-1x', strategy: buyAndHold('BH-EW-1x', members), sizing: fixed },
        { id: 'BH-BTC-VT20', strategy: buyAndHold('BH-BTC-VT20', ['BTCUSDT'], 1, false) },
        { id: 'BH-VT20', strategy: buyAndHold('BH-VT20', members, 1, false) },
      ];
      for (const def of defs) {
        const result = run(
          def.strategy,
          panels[universe],
          funding[treatment],
          ENS_1D_LS,
          {},
          def.sizing,
        );
        const m = periodMetrics(result, W[0], W[1], BOOTSTRAP);
        benchmarks.set(`${def.id}|${universe}|${treatment}`, m);
        benchmarkRows.push({
          benchmark: def.id,
          universe,
          funding_treatment: treatment,
          ...metricsRow(m),
        });
        for (const year of yearlyBreakdown(result)) {
          yearlyRows.push({ cell: def.id, universe, funding_treatment: treatment, ...year });
        }
      }
    }
  }
  benchmarkRows.push({ benchmark: 'CASH', total_return: 0, sharpe: 0, max_drawdown: 0 });
  writeOutput(outDir, 'benchmarks.csv', toCsv(benchmarkRows));
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));

  // 5. Cost and funding sensitivity (treatment ii base).
  const scenarios: { id: string; costs: Partial<CostConfig>; treatment: Treatment }[] = [
    { id: 'base (ii)', costs: {}, treatment: 'ii' },
    { id: 'funding (i) = 0', costs: {}, treatment: 'i' },
    { id: 'funding (ii) ×2', costs: { fundingMultiplier: 2 }, treatment: 'ii' },
    { id: 'fee10', costs: { takerFeeBps: 10 }, treatment: 'ii' },
    { id: 'fee15', costs: { takerFeeBps: 15 }, treatment: 'ii' },
    { id: 'slip5', costs: { slippageBps: 5 }, treatment: 'ii' },
    { id: 'pessimistic', costs: { takerFeeBps: 10, slippageBps: 5 }, treatment: 'ii' },
  ];
  const sensitivityRows: Row[] = [];
  const sensitivity = new Map<string, PeriodMetrics>();
  for (const universe of universes) {
    for (const scenario of scenarios) {
      const result = runCandidate(
        ENS_1D_LS,
        panels[universe],
        funding[scenario.treatment],
        scenario.costs,
      );
      const m = periodMetrics(result, W[0], W[1], BOOTSTRAP);
      sensitivity.set(`${universe}|${scenario.id}`, m);
      sensitivityRows.push({ universe, scenario: scenario.id, ...metricsRow(m) });
    }
  }
  writeOutput(outDir, 'sensitivity.csv', toCsv(sensitivityRows));
  log('sensitivity done');

  // 6. Perpetuals 2020-01 → 2026-11 (v1 data): integrity check, C6 and the OOS segment.
  log(`loading perpetuals from ${cacheDir}`);
  const perps = loadData(cacheDir, U12, PERP_FROM, PERP_TO);
  const perpPanel = panelAt(perps, U12, DAY_MS);
  const perpResults: Record<string, BacktestResult> = {
    U12: runCandidate(ENS_1D_LS, perpPanel, perps.funding),
    U2: runCandidate(ENS_1D_LS, selectSymbols(perpPanel, U2), perps.funding),
  };
  const perpMetrics: Record<string, { is: PeriodMetrics; oos: PeriodMetrics }> = {};
  const perpRows: Row[] = [];
  for (const [universe, result] of Object.entries(perpResults)) {
    const is = periodMetrics(result, IS[0], IS[1], BOOTSTRAP);
    const oos = periodMetrics(result, OOS[0], OOS[1], BOOTSTRAP);
    perpMetrics[universe] = { is, oos };
    perpRows.push({ universe, period: 'IS', ...metricsRow(is) });
    perpRows.push({ universe, period: 'OOS', ...metricsRow(oos) });
    log(
      `perps ${universe}: IS Sharpe ${is.sharpe.toFixed(2)}, OOS Sharpe ${oos.sharpe.toFixed(2)}`,
    );
  }
  writeOutput(outDir, 'perps-check.csv', toCsv(perpRows));

  // 7. Criteria on the spot window.
  const criteriaRows: Row[] = [];
  const criteria = new Map<string, Record<string, boolean>>();
  for (const universe of universes) {
    const other: UniverseId = universe === 'U2-spot' ? 'U12-spot' : 'U2-spot';
    for (const treatment of treatments) {
      const k = key(ENS_1D_LS, universe, treatment);
      const { w } = outcomes.get(k)!;
      const control = controls.get(k)!;
      const record = {
        C1: w.meanReturnCi.low > 0,
        C2: control.rank >= 0.95,
        C3: w.drawdown.maxDrawdown < 0.35,
        C4: outcomes.get(key(ENS_1D_LS, other, treatment))!.w.totalReturn > 0,
        C5: Number.isFinite(w.costShareOfGross) && w.costShareOfGross < 0.3,
        C6: perpMetrics.U12.is.sharpe > 0,
      };
      const all = Object.values(record).every(Boolean);
      criteria.set(k, { ...record, all });
      criteriaRows.push({
        universe,
        funding_treatment: treatment,
        decisive: universe === 'U2-spot' && treatment === 'ii',
        ...record,
        all,
        sharpe: w.sharpe,
        mean_ci_low: w.meanReturnCi.low,
        control_rank: control.rank,
        control_median: control.median,
      });
    }
  }
  writeOutput(outDir, 'criteria.csv', toCsv(criteriaRows));

  // 8. Pooled tests: spot window + v1 OOS.
  const segment = (
    label: string,
    result: BacktestResult,
    from: string,
    to: string,
  ): ReturnSegment => {
    const r = periodReturns(dailyEquity(result), from, to);
    return { label, days: r.days, returns: r.returns };
  };
  const pooledDefs: {
    id: string;
    spot: UniverseId;
    perp: string;
    treatment: Treatment;
    decisive: boolean;
    /** Start of the spot segment (W[0] unless post hoc). */
    from: string;
  }[] = [
    { id: 'P1', spot: 'U12-spot', perp: 'U12', treatment: 'ii', decisive: true, from: W[0] },
    { id: 'P2', spot: 'U2-spot', perp: 'U2', treatment: 'ii', decisive: false, from: W[0] },
    { id: 'P1', spot: 'U12-spot', perp: 'U12', treatment: 'i', decisive: false, from: W[0] },
    { id: 'P2', spot: 'U2-spot', perp: 'U2', treatment: 'i', decisive: false, from: W[0] },
    // Post hoc (not pre-registered): without the 2017 bubble quarter.
    {
      id: 'P1-sin2017',
      spot: 'U12-spot',
      perp: 'U12',
      treatment: 'ii',
      decisive: false,
      from: '2018-01-01',
    },
    {
      id: 'P2-sin2017',
      spot: 'U2-spot',
      perp: 'U2',
      treatment: 'ii',
      decisive: false,
      from: '2018-01-01',
    },
  ];
  const pooled: { def: (typeof pooledDefs)[number]; test: PooledTest }[] = [];
  const pooledRows: Row[] = [];
  for (const def of pooledDefs) {
    const test = pooledReturnTest(
      [
        segment('W', outcomes.get(key(ENS_1D_LS, def.spot, def.treatment))!.result, def.from, W[1]),
        segment('OOS', perpResults[def.perp], OOS[0], OOS[1]),
      ],
      BOOTSTRAP,
    );
    pooled.push({ def, test });
    pooledRows.push({
      test: def.id,
      spot_universe: def.spot,
      perp_universe: def.perp,
      funding_treatment: def.treatment,
      decisive: def.decisive,
      post_hoc: def.from !== W[0],
      spot_from: def.from,
      days: test.days,
      months: test.months,
      total_return: test.totalReturn,
      ann_mean: test.meanReturn.estimate,
      ann_mean_ci_low: test.meanReturn.low,
      ann_mean_ci_high: test.meanReturn.high,
      sharpe: test.sharpe.estimate,
      sharpe_ci_low: test.sharpe.low,
      sharpe_ci_high: test.sharpe.high,
      PC1: test.meanReturn.low > 0,
    });
    log(
      `pooled ${def.id} (${def.treatment}): mean ${(test.meanReturn.estimate * 100).toFixed(1)} % [${(test.meanReturn.low * 100).toFixed(1)}, ${(test.meanReturn.high * 100).toFixed(1)}], Sharpe ${test.sharpe.estimate.toFixed(2)} [${test.sharpe.low.toFixed(2)}, ${test.sharpe.high.toFixed(2)}]`,
    );
  }
  writeOutput(outDir, 'pooled.csv', toCsv(pooledRows));

  // 9. Summary markdown.
  const lines: string[] = [];
  const mark = (v: boolean) => (v ? 'sí' : 'no');
  lines.push('# Trend spot-history v1 — resumen generado', '');
  lines.push(
    `Candidata ${ENS_1D_LS.id} (huella ${candidateFingerprint(ENS_1D_LS)}); ventana W ${W[0]} → ${W[1]}; primer día con posición posible ${firstPositionDay}; semillas RANDOM ${seeds}; funding (ii) ${pct(ASSUMED_FUNDING, 0)} anual.`,
    '',
  );
  lines.push('## Cobertura spot', '');
  lines.push(
    markdownTable(
      [
        'Símbolo',
        'Primera hora',
        'Velas 1h',
        'Horas que faltan',
        'Huecos',
        'Mayor hueco (h, inicio)',
        'Horas con volumen 0',
        'Velas 1d',
      ],
      coverage.map((c) => [
        c.symbol,
        c.first_hour || '—',
        String(c.hourly_bars),
        String(c.missing_hours),
        String(c.gaps),
        c.longest_gap_hours ? `${c.longest_gap_hours} (${c.longest_gap_start})` : '0',
        String(c.zero_volume_hours),
        String(c.daily_bars),
      ]),
    ),
    '',
  );
  const metricCells = (m: PeriodMetrics) => [
    pct(m.totalReturn),
    pct(m.cagr),
    pct(m.annualVol),
    ci(m.sharpe, m.sharpeCi.low, m.sharpeCi.high),
    ci(m.meanReturnCi.estimate * 100, m.meanReturnCi.low * 100, m.meanReturnCi.high * 100, 1),
    `${pct(m.drawdown.maxDrawdown)} (${m.drawdown.maxDurationDays} d; ${m.drawdown.peakDay ?? '—'} → ${m.drawdown.troughDay ?? '—'})`,
    num(m.annualTurnover, 1),
    num(m.avgGrossExposure),
    pct(m.costShareOfGross, 0),
    `${m.trades.trades} (${pct(m.trades.hitRate, 0)})`,
  ];
  const metricHeader = [
    'Total',
    'CAGR',
    'Vol',
    'Sharpe [IC]',
    'Media anual % [IC]',
    'Max DD (dur.; pico → valle)',
    'Rotación',
    'Expo. bruta',
    'Costes/bruto',
    'Ops (acierto)',
  ];
  lines.push('## Candidata y variante LO en W', '');
  lines.push(
    markdownTable(
      ['Celda', 'Universo', 'Funding', ...metricHeader],
      [ENS_1D_LS, ENS_1D_LO].flatMap((c) =>
        universes.flatMap((u) =>
          treatments.map((t) => [c.id, u, t, ...metricCells(outcomes.get(key(c, u, t))!.w)]),
        ),
      ),
    ),
    '',
  );
  const primary = outcomes.get(key(ENS_1D_LS, 'U2-spot', 'ii'))!.w;
  lines.push(
    `Costes de la principal (U2-spot, ii): bruto ${num(primary.costs.grossPnl, 0)}; comisiones ${num(primary.costs.fees, 0)}, slippage ${num(primary.costs.slippage, 0)}, funding ${num(primary.costs.funding, 0)}.`,
    '',
  );
  lines.push('## Controles', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'Universo',
        'Funding',
        'Sharpe',
        'RANDOM mediana',
        'RANDOM p95',
        'Rango',
        'SIGN_FLIP Sharpe',
        'SIGN_FLIP total',
      ],
      [ENS_1D_LS, ENS_1D_LO].flatMap((c) =>
        universes.flatMap((u) =>
          treatments.map((t) => {
            const s = controls.get(key(c, u, t))!;
            return [
              c.id,
              u,
              t,
              num(outcomes.get(key(c, u, t))!.w.sharpe),
              num(s.median),
              num(s.p95),
              num(s.rank, 3),
              num(s.flip.sharpe),
              pct(s.flip.totalReturn),
            ];
          }),
        ),
      ),
    ),
    '',
  );
  lines.push('## Referencias (W)', '');
  lines.push(
    markdownTable(
      ['Referencia', 'Universo', 'Funding', ...metricHeader],
      [...benchmarks.entries()].map(([k, m]) => [...k.split('|'), ...metricCells(m)]),
    ),
    '',
  );
  lines.push('Efectivo: 0 %.', '');
  lines.push('## Por año (rendimiento / Sharpe / max DD)', '');
  const yearIds = ['2017W', '2018', '2019'];
  const yearly = (cell: string, universe: string, treatment: string) =>
    yearIds.map((y) => {
      const row = yearlyRows.find(
        (r) =>
          r.cell === cell &&
          r.universe === universe &&
          r.funding_treatment === treatment &&
          r.year === y,
      );
      return row
        ? `${pct(row.ret as number)} / ${num(row.sharpe as number)} / ${pct(row.maxDrawdown as number)}`
        : '—';
    });
  lines.push(
    markdownTable(
      ['Serie', 'Universo', 'Funding', ...yearIds],
      [
        ...[ENS_1D_LS.id, ENS_1D_LO.id].flatMap((c) =>
          universes.flatMap((u) => treatments.map((t) => [c, u, t, ...yearly(c, u, t)])),
        ),
        ...['BH-BTC-1x', 'BH-EW-1x'].flatMap((b) =>
          universes.map((u) => [b, u, 'i', ...yearly(b, u, 'i')]),
        ),
      ],
    ),
    '',
  );
  lines.push(
    '(2017W = 2017-10-18 → 2017-12-31; las referencias de 2017 cuentan desde la primera vela.)',
    '',
  );
  lines.push('## Sensibilidad (ens-1d-LS, W: Sharpe / total / media anual IC inferior)', '');
  lines.push(
    markdownTable(
      ['Escenario', ...universes],
      scenarios.map((s) => [
        s.id,
        ...universes.map((u) => {
          const m = sensitivity.get(`${u}|${s.id}`)!;
          return `${num(m.sharpe)} / ${pct(m.totalReturn, 0)} / ${num(m.meanReturnCi.low * 100, 1)}`;
        }),
      ]),
    ),
    '',
  );
  lines.push('## Perpetuos (comprobación de integridad y C6)', '');
  lines.push(
    markdownTable(
      ['Universo', 'Periodo', ...metricHeader],
      Object.entries(perpMetrics).flatMap(([u, m]) => [
        [u, 'IS', ...metricCells(m.is)],
        [u, 'OOS', ...metricCells(m.oos)],
      ]),
    ),
    '',
  );
  lines.push('## Criterios en W (ens-1d-LS)', '');
  lines.push(
    markdownTable(
      ['Universo', 'Funding', 'Decisivo', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'Todos'],
      universes.flatMap((u) =>
        treatments.map((t) => {
          const c = criteria.get(key(ENS_1D_LS, u, t))!;
          return [
            u,
            t,
            mark(u === 'U2-spot' && t === 'ii'),
            mark(c.C1),
            mark(c.C2),
            mark(c.C3),
            mark(c.C4),
            mark(c.C5),
            mark(c.C6),
            mark(c.all),
          ];
        }),
      ),
    ),
    '',
  );
  lines.push('## Prueba combinada (W + OOS v1, bloques de mes)', '');
  lines.push(
    markdownTable(
      [
        'Prueba',
        'Spot',
        'Perps',
        'Funding spot',
        'Spot desde',
        'Decisiva',
        'Días',
        'Meses',
        'Total',
        'Media anual % [IC]',
        'Sharpe [IC]',
        'PC1',
      ],
      pooled.map(({ def, test }) => [
        def.id,
        def.spot,
        def.perp,
        def.treatment,
        def.from,
        mark(def.decisive),
        String(test.days),
        String(test.months),
        pct(test.totalReturn),
        ci(
          test.meanReturn.estimate * 100,
          test.meanReturn.low * 100,
          test.meanReturn.high * 100,
          1,
        ),
        ci(test.sharpe.estimate, test.sharpe.low, test.sharpe.high),
        mark(test.meanReturn.low > 0),
      ]),
    ),
    '',
    'Las filas `*-sin2017` son post hoc (no pre-registradas): el tramo spot empieza en 2018-01-01.',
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
