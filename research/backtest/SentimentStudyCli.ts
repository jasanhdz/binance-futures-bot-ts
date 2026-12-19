/**
 * research:backtest:sentiment-study — runs the pre-registered market sentiment extremes
 * study v1 (docs/research/reports/2026-12-sentiment-h7-v1.md, hypothesis H7) on cached
 * public data and writes CSVs plus a markdown summary. Offline: download the data first.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CACHE_DIR, dayRange, loadMetricsDays } from '../data/binance-public';
import {
  blockBootstrapCi,
  expectedMaxSharpe,
  mean,
  probabilisticSharpe,
  quantile,
} from '../lib/stats';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { DAY_MS } from './bars';
import { percentileRank } from './controls';
import { loadData, panelAt } from './data';
import {
  type BacktestResult,
  type CostConfig,
  type SizingConfig,
  type Strategy,
  runBacktest,
} from './engine';
import { ENS_1D_LS, PERP_BASE_COSTS, U12, XS_7D_R1D } from './frozenCandidates';
import { xsCarryStrategy } from './funding';
import {
  annualizedSharpe,
  costTotals,
  dailyEquity,
  periodMetrics,
  periodReturns,
  yearlyBreakdown,
} from './metrics';
import { type Row, markdownTable, num, pct, toCsv, writeOutput } from './report';
import {
  buckets,
  composite,
  contrarianDirection,
  countEpisodes,
  crossSectionalMean,
  dailyMetrics,
  dayOfMs,
  directionWeights,
  filterSignals,
  firstFinite,
  oiTrend,
  onGrid,
  parseFearGreedJson,
  shuffleRuns,
  trailingFundingOnGrid,
  trailingMean,
  trailingPercentRank,
} from './sentiment';
import { buyAndHold, matrixStrategy, trendStrategy } from './strategies';

const HELP = `
Usage: npm run research:backtest:sentiment-study -- [options]

Runs the pre-registered market sentiment extremes study v1 (hypothesis H7): a daily
composite of five crowd-sentiment components (Fear & Greed, aggregate funding, open
interest trend, top-trader long/short account ratio, taker buy/sell imbalance), each a
365-day trailing percentile rank, bucketed into euphoria / neutral / panic. Variant A
trades it contrarian on BTC, ETH or U12 (holds 3/7/14 days, 24 cells); variant B filters
the frozen trend candidate ens-1d-LS (8 cells). Reports all cells IS/OOS, random-timing /
random-mask / inverted controls, buy-and-hold, yearly tables, drawdowns, cost share,
paired bootstrap of the filter improvement, cost sensitivity, correlations with
ens-1d-LS and xs-7d-r1d, the deflated Sharpe and the pre-registered criteria.
Offline: reads cached public data only.

Download first (public, no keys):
  S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
  npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind metrics --symbols $S --from 2021-12-01 --to 2026-11-30
  mkdir -p research/data/cache/alternative-me
  curl -sS -o research/data/cache/alternative-me/fng.json 'https://api.alternative.me/fng/?limit=0&format=json'

Options:
  --cache-dir <dir>     public data cache (default research/data/cache/binance-public)
  --fng-file <file>     Fear & Greed JSON (default <cache-dir>/../alternative-me/fng.json)
  --out-dir <dir>       outputs (default research/data/cache/reports/sentiment-h7-v1)
  --seeds <n>           random-control seeds per cell (default 200, pre-registered)
  --help                show this help

Outputs: coverage.csv, sentiment-daily.csv, buckets.csv, cells.csv, controls.csv,
yearly.csv, sensitivity.csv, correlations.csv, criteria.csv, equity-<primary>.csv,
summary.md.
`;

const DATA_FROM = '2020-01-01';
const DATA_TO = '2026-11-30';
const FNG_FROM = '2018-02-01';
const METRICS_FROM = '2021-12-01';
const IS_COMP: readonly [string, string] = ['2022-01-01', '2023-12-31'];
const IS_FG: readonly [string, string] = ['2020-01-01', '2023-12-31'];
const OOS: readonly [string, string] = ['2024-01-01', '2026-11-30'];
const OOS_YEARS = ['2024', '2025', '2026'];
const BOOTSTRAP = { iterations: 2000, seed: 1 };
const PRIMARY_CONFIDENCE = 0.975;
const PRIMARY_A = 'A-COMP-U12-q20-h7';
const PRIMARY_B = 'B-COMP-q20-half';
const MIN_OOS_EPISODES = 10;

const FIXED_1X: Partial<SizingConfig> = { mode: 'fixed', maxGrossLeverage: 2, rebalanceBand: 0.25 };
const TREND_SIZING = ENS_1D_LS.sizing;

type Signal = 'COMP' | 'FG';
interface Cell {
  readonly id: string;
  readonly variant: 'A' | 'B';
  readonly family: 'A-COMP' | 'A-FG' | 'B';
  readonly signal: Signal;
  readonly q: number;
  readonly asset?: 'BTC' | 'ETH' | 'U12';
  readonly hold?: number;
  readonly action?: 'half' | 'skip';
}

function studyCells(): Cell[] {
  const cells: Cell[] = [];
  for (const asset of ['BTC', 'ETH', 'U12'] as const) {
    for (const q of [0.1, 0.2]) {
      for (const hold of [3, 7, 14]) {
        cells.push({
          id: `A-COMP-${asset}-q${q * 100}-h${hold}`,
          variant: 'A',
          family: 'A-COMP',
          signal: 'COMP',
          q,
          asset,
          hold,
        });
      }
    }
  }
  for (const asset of ['BTC', 'U12'] as const) {
    for (const hold of [3, 7, 14]) {
      cells.push({
        id: `A-FG-${asset}-q20-h${hold}`,
        variant: 'A',
        family: 'A-FG',
        signal: 'FG',
        q: 0.2,
        asset,
        hold,
      });
    }
  }
  for (const signal of ['COMP', 'FG'] as const) {
    for (const q of [0.1, 0.2]) {
      for (const action of ['half', 'skip'] as const) {
        cells.push({
          id: `B-${signal}-q${q * 100}-${action}`,
          variant: 'B',
          family: 'B',
          signal,
          q,
          action,
        });
      }
    }
  }
  return cells;
}

const assetsOf = (asset: 'BTC' | 'ETH' | 'U12'): readonly string[] =>
  asset === 'BTC' ? ['BTCUSDT'] : asset === 'ETH' ? ['ETHUSDT'] : U12;

interface CostScenario {
  readonly id: string;
  readonly costs: CostConfig;
}
const SCENARIOS: readonly CostScenario[] = [
  { id: 'base', costs: PERP_BASE_COSTS },
  { id: 'fee2x', costs: { ...PERP_BASE_COSTS, takerFeeBps: 10 } },
  { id: 'slip5', costs: { ...PERP_BASE_COSTS, slippageBps: 5 } },
  { id: 'fee2x-slip5', costs: { ...PERP_BASE_COSTS, takerFeeBps: 10, slippageBps: 5 } },
  { id: 'funding0', costs: { ...PERP_BASE_COSTS, fundingMultiplier: 0 } },
];

function log(message: string): void {
  process.stderr.write(`[sentiment-study] ${message}\n`);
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

/** Daily net returns of a period (aligned on the same panel days for every result). */
function returnsOf(result: BacktestResult, period: readonly [string, string]) {
  return periodReturns(dailyEquity(result), period[0], period[1]);
}

/** (fees + slippage) / (price PnL + funding received); NaN when the denominator ≤ 0. */
function costShare(result: BacktestResult, period: readonly [string, string]): number {
  const c = costTotals(result, period[0], period[1]);
  const preCost = c.grossPnl - c.funding;
  return preCost > 0 ? (c.fees + c.slippage) / preCost : Number.NaN;
}

const blocked = (days: readonly string[], values: readonly number[]) =>
  values.map((value, i) => ({ block: days[i].slice(0, 7), value }));

function maxDrawdownOf(returns: readonly number[]): number {
  let equity = 1;
  let peak = 1;
  let worst = 0;
  for (const r of returns) {
    equity *= 1 + r;
    peak = Math.max(peak, equity);
    worst = Math.max(worst, 1 - equity / peak);
  }
  return worst;
}

function yearlySums(days: readonly string[], values: readonly number[]): Map<string, number> {
  const out = new Map<string, number>();
  days.forEach((day, i) => out.set(day.slice(0, 4), (out.get(day.slice(0, 4)) ?? 0) + values[i]));
  return out;
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const fngFile =
    optionValue(argv, '--fng-file') ?? join(cacheDir, '..', 'alternative-me', 'fng.json');
  const outDir =
    optionValue(argv, '--out-dir') ??
    DEFAULT_CACHE_DIR.replace(/binance-public$/, 'reports/sentiment-h7-v1');
  const seeds = Number(optionValue(argv, '--seeds') ?? '200');
  const cells = studyCells();
  const started = Date.now();

  // ---------------------------------------------------------------- data
  log(`loading klines and funding from ${cacheDir}`);
  const data = loadData(cacheDir, U12, DATA_FROM, DATA_TO);
  const panel = panelAt(data, U12, DAY_MS);
  const n = panel.openTimeMs.length;
  const days = Array.from(panel.openTimeMs, dayOfMs);
  const dayStart = Array.from(panel.openTimeMs);
  const closes: Record<string, Float64Array> = {};
  for (const symbol of U12) closes[symbol] = panel.series[symbol].close;

  // Fear & Greed on an extended grid (history since 2018 fills the rank windows).
  const fngMap = parseFearGreedJson(readFileSync(fngFile, 'utf8'));
  const fngDays = dayRange(FNG_FROM, DATA_TO);
  const fngValues = onGrid(fngDays, fngMap);
  const fngRankExt = trailingPercentRank(fngValues);
  const fngSignalRankExt = trailingPercentRank(fngRankExt);
  const toPanel = (values: Float64Array) =>
    onGrid(days, new Map(fngDays.map((day, i) => [day, values[i]])));
  const fgValue = toPanel(fngValues);
  const fgRank = toPanel(fngRankExt);
  const fgSignalRank = toPanel(fngSignalRankExt);

  // Metrics components (all symbols from 2021-12-01) and aggregate funding.
  const oiSeries: Float64Array[] = [];
  const lsrSeries: Float64Array[] = [];
  const takerSeries: Float64Array[] = [];
  const fundingSeries: Float64Array[] = [];
  const coverageRows: Row[] = [];
  for (const symbol of U12) {
    const rows = loadMetricsDays(cacheDir, symbol, dayRange(METRICS_FROM, DATA_TO));
    const dm = dailyMetrics(rows, days);
    oiSeries.push(oiTrend(dm.openInterest));
    lsrSeries.push(dm.logTopAccountRatio);
    takerSeries.push(trailingMean(dm.logTakerRatio, 7));
    fundingSeries.push(trailingFundingOnGrid(dayStart, data.funding[symbol] ?? [], 7));
    const c = data.coverage.find((x) => x.symbol === symbol)!;
    const validDays = (a: Float64Array) => a.filter(Number.isFinite).length;
    coverageRows.push({
      symbol,
      klines_first_day: c.firstDay,
      klines_last_day: c.lastDay,
      missing_hours: c.missingHours,
      funding_events: c.fundingEvents,
      metrics_snapshots: rows.length,
      metrics_first_day: rows[0] ? dayOfMs(rows[0].timeMs) : '',
      metrics_last_day: rows.length ? dayOfMs(rows[rows.length - 1].timeMs) : '',
      oi_days: validDays(dm.openInterest),
      top_ratio_days: validDays(dm.logTopAccountRatio),
      taker_days: validDays(dm.logTakerRatio),
    });
    log(`${symbol}: ${rows.length} metrics snapshots, ${c.fundingEvents} funding events`);
  }
  const fgFirst = fngDays.find((day) => fngMap.has(day));
  coverageRows.push({
    symbol: 'FEAR_GREED',
    metrics_first_day: fgFirst,
    metrics_last_day: [...fngMap.keys()].sort().pop(),
    metrics_snapshots: fngMap.size,
    oi_days: fngDays.filter((day) => !fngMap.has(day)).length,
  });
  writeOutput(outDir, 'coverage.csv', toCsv(coverageRows));

  const components = {
    FG: fgValue,
    FUND: crossSectionalMean(fundingSeries, n),
    OI: crossSectionalMean(oiSeries, n),
    LSR: crossSectionalMean(lsrSeries, n),
    TAKER: crossSectionalMean(takerSeries, n),
  };
  const ranks = {
    FG: fgRank,
    FUND: trailingPercentRank(components.FUND),
    OI: trailingPercentRank(components.OI),
    LSR: trailingPercentRank(components.LSR),
    TAKER: trailingPercentRank(components.TAKER),
  };
  const comp = composite(Object.values(ranks), n);
  const signalRank: Record<Signal, Float64Array> = {
    COMP: trailingPercentRank(comp),
    FG: fgSignalRank,
  };
  const bucketOf = (signal: Signal, q: number) => buckets(signalRank[signal], q);
  log(
    `composite valid from ${days[firstFinite(comp)]}, ranked from ${days[firstFinite(signalRank.COMP)]}; FG ranked from ${days[firstFinite(signalRank.FG)]}`,
  );
  const dailyRows: Row[] = days.map((day, i) => ({
    day,
    fg: components.FG[i],
    fund_annual: components.FUND[i],
    oi_7_30: components.OI[i],
    log_top_account_ratio: components.LSR[i],
    log_taker_7d: components.TAKER[i],
    rank_fg: ranks.FG[i],
    rank_fund: ranks.FUND[i],
    rank_oi: ranks.OI[i],
    rank_lsr: ranks.LSR[i],
    rank_taker: ranks.TAKER[i],
    composite: comp[i],
    composite_rank: signalRank.COMP[i],
    fg_signal_rank: signalRank.FG[i],
    bucket_comp_q20: bucketOf('COMP', 0.2)[i],
    bucket_fg_q20: bucketOf('FG', 0.2)[i],
  }));
  writeOutput(outDir, 'sentiment-daily.csv', toCsv(dailyRows));

  // Component correlations (descriptive, days with every component).
  const componentCorr: Row[] = [];
  const names = Object.keys(ranks) as (keyof typeof ranks)[];
  const valid = days.map((_, i) => names.every((k) => Number.isFinite(ranks[k][i])));
  for (const a of names) {
    const row: Record<string, string | number> = { component: a };
    for (const b of names) {
      const xa: number[] = [];
      const xb: number[] = [];
      for (let i = 0; i < n; i += 1) {
        if (!valid[i]) continue;
        xa.push(ranks[a][i]);
        xb.push(ranks[b][i]);
      }
      row[b] = correlation(xa, xb);
    }
    componentCorr.push(row);
  }

  // Bucket statistics per period.
  const bucketRows: Row[] = [];
  for (const signal of ['COMP', 'FG'] as const) {
    for (const q of [0.1, 0.2]) {
      const b = bucketOf(signal, q);
      for (const [period, range] of [
        ['IS', signal === 'COMP' ? IS_COMP : IS_FG],
        ['OOS', OOS],
      ] as const) {
        let eu = 0;
        let pa = 0;
        let ne = 0;
        let missing = 0;
        days.forEach((day, i) => {
          if (day < range[0] || day > range[1]) return;
          if (!Number.isFinite(signalRank[signal][i])) missing += 1;
          else if (b[i] === 1) eu += 1;
          else if (b[i] === -1) pa += 1;
          else ne += 1;
        });
        bucketRows.push({
          signal,
          q,
          period,
          euphoria_days: eu,
          panic_days: pa,
          neutral_days: ne,
          missing_days: missing,
        });
      }
    }
  }
  writeOutput(outDir, 'buckets.csv', toCsv(bucketRows));

  // ---------------------------------------------------------------- runner
  const run = (strategy: Strategy, sizing: Partial<SizingConfig>, costs = PERP_BASE_COSTS) =>
    runBacktest({ panel, funding: data.funding, strategy, costs, sizing });

  log('running references');
  const ensResult = run(trendStrategy('ens-1d-LS', ENS_1D_LS.rules, false), TREND_SIZING);
  const ensSignals = ensResult.signals;
  const ensReplay = run(matrixStrategy('ens-replay', ensSignals), TREND_SIZING);
  const replayGap = Math.abs(ensReplay.equity[n - 1] - ensResult.equity[n - 1]);
  if (replayGap > 1e-6) throw new Error(`ens-1d-LS replay differs by ${replayGap}`);
  const xsResult = run(xsCarryStrategy('xs-7d-r1d', XS_7D_R1D), XS_7D_R1D.sizing);
  const references: { id: string; result: BacktestResult }[] = [
    { id: 'ens-1d-LS', result: ensResult },
    { id: 'xs-7d-r1d', result: xsResult },
    { id: 'BH-BTC-1x', result: run(buyAndHold('BH-BTC-1x', ['BTCUSDT'], 1, false), FIXED_1X) },
    { id: 'BH-ETH-1x', result: run(buyAndHold('BH-ETH-1x', ['ETHUSDT'], 1, false), FIXED_1X) },
    { id: 'BH-U12-1x', result: run(buyAndHold('BH-U12-1x', U12), FIXED_1X) },
  ];
  const refById = new Map(references.map((r) => [r.id, r.result]));
  const bhOf = (asset: 'BTC' | 'ETH' | 'U12') => refById.get(`BH-${asset}-1x`)!;
  const ensOos = returnsOf(ensResult, OOS);
  const oosDays = ensOos.days;
  const refOos = (id: string) => returnsOf(refById.get(id)!, OOS).returns;

  // ---------------------------------------------------------------- cells
  interface Outcome {
    readonly cell: Cell;
    readonly result: BacktestResult;
    readonly isPeriod: readonly [string, string];
    /** Statistic series: net returns (A) or filtered − unfiltered (B). */
    readonly statOos: readonly number[];
    readonly statIs: readonly number[];
    readonly statIsDays: readonly string[];
    readonly controlSharpes: number[];
    readonly invertedSharpe: number;
    readonly invertedStatMean: number;
    readonly episodesOos: number;
    readonly episodesIs: number;
  }
  const outcomes: Outcome[] = [];
  const cellRows: Row[] = [];
  const controlRows: Row[] = [];
  const yearlyRows: Row[] = [];
  const oosFrom = days.indexOf(OOS[0]);

  const strategyFor = (cell: Cell, bucket: ArrayLike<number>, inverted = false, tag = '') => {
    if (cell.variant === 'A') {
      const direction = contrarianDirection(bucket, cell.hold!, inverted);
      return {
        direction,
        strategy: matrixStrategy(
          `${cell.id}${tag}`,
          directionWeights(direction, assetsOf(cell.asset!), closes),
        ),
        sizing: FIXED_1X,
      };
    }
    const scale = cell.action === 'half' ? 0.5 : 0;
    return {
      direction: undefined,
      strategy: matrixStrategy(
        `${cell.id}${tag}`,
        filterSignals(ensSignals, bucket, scale, inverted),
      ),
      sizing: TREND_SIZING,
    };
  };
  const statSeries = (cell: Cell, result: BacktestResult, period: readonly [string, string]) => {
    const r = returnsOf(result, period);
    if (cell.variant === 'A') return { days: r.days, values: r.returns };
    const base = returnsOf(ensResult, period).returns;
    return { days: r.days, values: r.returns.map((x, i) => x - base[i]) };
  };

  for (const cell of cells) {
    const bucket = bucketOf(cell.signal, cell.q);
    const isPeriod = cell.signal === 'COMP' ? IS_COMP : IS_FG;
    const main = strategyFor(cell, bucket);
    const result = run(main.strategy, main.sizing);
    const inv = strategyFor(cell, bucket, true, '#inverted');
    const invResult = run(inv.strategy, inv.sizing);
    // Random controls: the cell's own series (direction in A, buckets in B) run-shuffled.
    const from = firstFinite(signalRank[cell.signal]);
    const controlSharpes: number[] = [];
    for (let seed = 1; seed <= seeds; seed += 1) {
      let strategy: Strategy;
      let sizing: Partial<SizingConfig>;
      if (cell.variant === 'A') {
        const direction = shuffleRuns(main.direction!, from, seed);
        strategy = matrixStrategy(
          `${cell.id}#random-${seed}`,
          directionWeights(direction, assetsOf(cell.asset!), closes),
        );
        sizing = FIXED_1X;
      } else {
        const shuffled = shuffleRuns(Float64Array.from(bucket), from, seed);
        strategy = strategyFor(cell, shuffled, false, `#random-${seed}`).strategy;
        sizing = TREND_SIZING;
      }
      controlSharpes.push(annualizedSharpe(returnsOf(run(strategy, sizing), OOS).returns));
    }
    const statOos = statSeries(cell, result, OOS).values;
    const statIs = statSeries(cell, result, isPeriod);
    const isStart = days.indexOf(isPeriod[0]);
    const outcome: Outcome = {
      cell,
      result,
      isPeriod,
      statOos,
      statIs: statIs.values,
      statIsDays: statIs.days,
      controlSharpes,
      invertedSharpe: annualizedSharpe(returnsOf(invResult, OOS).returns),
      invertedStatMean: mean(statSeries(cell, invResult, OOS).values) * 365,
      episodesOos: main.direction ? countEpisodes(main.direction, oosFrom, n - 1) : Number.NaN,
      episodesIs: main.direction ? countEpisodes(main.direction, isStart, oosFrom - 1) : Number.NaN,
    };
    outcomes.push(outcome);
    for (const [period, range] of [
      ['IS', isPeriod],
      ['OOS', OOS],
    ] as const) {
      const m = periodMetrics(result, range[0], range[1], BOOTSTRAP);
      const stat = period === 'OOS' ? statOos : statIs.values;
      const statDays = period === 'OOS' ? oosDays : statIs.days;
      const statCi = blockBootstrapCi(blocked(statDays, stat), BOOTSTRAP);
      cellRows.push({
        cell: cell.id,
        family: cell.family,
        period,
        from: range[0],
        to: range[1],
        total_return: m.totalReturn,
        cagr: m.cagr,
        sharpe: m.sharpe,
        sharpe_low: m.sharpeCi.low,
        sharpe_high: m.sharpeCi.high,
        mean_ann: m.meanReturnCi.estimate,
        mean_ann_low: m.meanReturnCi.low,
        mean_ann_high: m.meanReturnCi.high,
        max_drawdown: m.drawdown.maxDrawdown,
        avg_gross_exposure: m.avgGrossExposure,
        time_in_market: m.timeInMarket,
        cost_share: costShare(result, range),
        fees: m.costs.fees,
        slippage: m.costs.slippage,
        funding_paid: m.costs.funding,
        stat_mean_ann: statCi.estimate * 365,
        stat_mean_ann_low: statCi.low * 365,
        stat_mean_ann_high: statCi.high * 365,
        stat_sharpe: annualizedSharpe(stat),
        episodes: period === 'OOS' ? outcome.episodesOos : outcome.episodesIs,
      });
    }
    controlRows.push({
      cell: cell.id,
      oos_sharpe: annualizedSharpe(returnsOf(result, OOS).returns),
      random_p50: quantile(controlSharpes, 0.5),
      random_p95: quantile(controlSharpes, 0.95),
      rank: percentileRank(annualizedSharpe(returnsOf(result, OOS).returns), controlSharpes),
      inverted_oos_sharpe: outcome.invertedSharpe,
      inverted_stat_mean_ann: outcome.invertedStatMean,
      buy_and_hold_oos_sharpe:
        cell.variant === 'A'
          ? annualizedSharpe(returnsOf(bhOf(cell.asset!), OOS).returns)
          : annualizedSharpe(refOos('BH-BTC-1x')),
      unfiltered_oos_sharpe: cell.variant === 'B' ? annualizedSharpe(ensOos.returns) : '',
    });
    const diffByYear =
      cell.variant === 'B'
        ? (() => {
            const all = statSeries(cell, result, [DATA_FROM, DATA_TO]);
            return yearlySums(all.days, all.values);
          })()
        : undefined;
    for (const y of yearlyBreakdown(result)) {
      yearlyRows.push({ cell: cell.id, ...y, diff_sum: diffByYear?.get(y.year) });
    }
    log(
      `${cell.id}: OOS Sharpe ${annualizedSharpe(returnsOf(result, OOS).returns).toFixed(2)} (random p95 ${quantile(controlSharpes, 0.95).toFixed(2)}), stat ${(mean(statOos) * 365 * 100).toFixed(2)} %/y`,
    );
  }
  for (const ref of references) {
    for (const y of yearlyBreakdown(ref.result)) yearlyRows.push({ cell: ref.id, ...y });
    for (const [period, range] of [
      ['IS-COMP', IS_COMP],
      ['IS-FG', IS_FG],
      ['OOS', OOS],
    ] as const) {
      const m = periodMetrics(ref.result, range[0], range[1], BOOTSTRAP);
      cellRows.push({
        cell: ref.id,
        family: 'reference',
        period,
        from: range[0],
        to: range[1],
        total_return: m.totalReturn,
        cagr: m.cagr,
        sharpe: m.sharpe,
        sharpe_low: m.sharpeCi.low,
        sharpe_high: m.sharpeCi.high,
        mean_ann: m.meanReturnCi.estimate,
        mean_ann_low: m.meanReturnCi.low,
        mean_ann_high: m.meanReturnCi.high,
        max_drawdown: m.drawdown.maxDrawdown,
        avg_gross_exposure: m.avgGrossExposure,
        time_in_market: m.timeInMarket,
        cost_share: costShare(ref.result, range),
      });
    }
  }
  writeOutput(outDir, 'cells.csv', toCsv(cellRows));
  writeOutput(outDir, 'controls.csv', toCsv(controlRows));
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));
  for (const id of [PRIMARY_A, PRIMARY_B]) {
    const o = outcomes.find((x) => x.cell.id === id)!;
    const series = dailyEquity(o.result);
    writeOutput(
      outDir,
      `equity-${id}.csv`,
      toCsv(series.days.map((day, i) => ({ day, equity: series.equity[i] }))),
    );
  }

  // ---------------------------------------------------------------- sensitivity
  log('cost sensitivity of the primaries');
  const sensitivityRows: Row[] = [];
  for (const scenario of SCENARIOS) {
    const ensS = run(matrixStrategy('ens', ensSignals), TREND_SIZING, scenario.costs);
    for (const id of [PRIMARY_A, PRIMARY_B]) {
      const o = outcomes.find((x) => x.cell.id === id)!;
      const s = strategyFor(o.cell, bucketOf(o.cell.signal, o.cell.q));
      const result = run(s.strategy, s.sizing, scenario.costs);
      const r = returnsOf(result, OOS).returns;
      const base = returnsOf(ensS, OOS).returns;
      sensitivityRows.push({
        scenario: scenario.id,
        cell: id,
        oos_total_return: r.reduce((acc, x) => acc * (1 + x), 1) - 1,
        oos_sharpe: annualizedSharpe(r),
        oos_mean_ann: mean(r) * 365,
        unfiltered_oos_sharpe: o.cell.variant === 'B' ? annualizedSharpe(base) : '',
        diff_mean_ann: o.cell.variant === 'B' ? mean(r.map((x, i) => x - base[i])) * 365 : '',
      });
    }
  }
  writeOutput(outDir, 'sensitivity.csv', toCsv(sensitivityRows));

  // ---------------------------------------------------------------- correlations
  const ensR = ensOos.returns;
  const xsR = refOos('xs-7d-r1d');
  const btcR = refOos('BH-BTC-1x');
  const correlationRows: Row[] = outcomes.map((o) => {
    const r = returnsOf(o.result, OOS).returns;
    return {
      cell: o.cell.id,
      net_vs_ens: correlation(r, ensR),
      net_vs_xs: correlation(r, xsR),
      net_vs_btc: correlation(r, btcR),
      stat_vs_ens: correlation(o.statOos, ensR),
      stat_vs_xs: correlation(o.statOos, xsR),
      stat_vs_btc: correlation(o.statOos, btcR),
    };
  });
  correlationRows.push({
    cell: 'ens-1d-LS',
    net_vs_ens: 1,
    net_vs_xs: correlation(ensR, xsR),
    net_vs_btc: correlation(ensR, btcR),
  });
  writeOutput(outDir, 'correlations.csv', toCsv(correlationRows));

  // ---------------------------------------------------------------- criteria
  const perDayVariance = (values: number[]) => {
    const m = mean(values);
    return values.reduce((acc, x) => acc + (x - m) ** 2, 0) / Math.max(1, values.length - 1);
  };
  const statSharpePerDay = (o: Outcome) => annualizedSharpe(o.statOos) / Math.sqrt(365);
  const sr0 = expectedMaxSharpe(
    outcomes.length,
    perDayVariance(outcomes.map(statSharpePerDay).filter(Number.isFinite)),
  );
  const familySr0 = new Map<string, number>();
  for (const family of ['A-COMP', 'A-FG', 'B']) {
    const group = outcomes.filter((o) => o.cell.family === family);
    familySr0.set(
      family,
      expectedMaxSharpe(
        group.length,
        perDayVariance(group.map(statSharpePerDay).filter(Number.isFinite)),
      ),
    );
  }
  const bonferroni = 1 - 0.05 / cells.length;
  const criteriaRows: Row[] = [];
  for (const o of outcomes) {
    const { cell, result } = o;
    const primary = cell.id === PRIMARY_A || cell.id === PRIMARY_B;
    const ciPrimary = blockBootstrapCi(blocked(oosDays, o.statOos), {
      ...BOOTSTRAP,
      confidence: PRIMARY_CONFIDENCE,
    });
    const ciBonferroni = blockBootstrapCi(blocked(oosDays, o.statOos), {
      iterations: 10_000,
      seed: 1,
      confidence: bonferroni,
    });
    const oosReturns = returnsOf(result, OOS).returns;
    const sharpe = annualizedSharpe(oosReturns);
    const rank = percentileRank(sharpe, o.controlSharpes);
    const dd = maxDrawdownOf(oosReturns);
    const share = costShare(result, OOS);
    const yearStat = yearlySums(oosDays, o.statOos);
    const positiveYears = OOS_YEARS.filter((y) => (yearStat.get(y) ?? 0) > 0).length;
    const isOk = cell.variant === 'A' ? annualizedSharpe(o.statIs) > 0 : mean(o.statIs) > 0;
    const c1 = ciPrimary.low > 0;
    const c2 = rank >= 0.95;
    const c3 = dd < 0.35;
    const c4 = Number.isFinite(share) && share < 0.3;
    const c5 = positiveYears >= 2 && isOk;
    const c6 = cell.variant === 'A' ? o.episodesOos >= MIN_OOS_EPISODES : true;
    const dsr = probabilisticSharpe(o.statOos, sr0);
    const all = c1 && c2 && c3 && c4 && c5 && c6;
    criteriaRows.push({
      cell: cell.id,
      family: cell.family,
      primary,
      stat_mean_ann: mean(o.statOos) * 365,
      ci975_low_ann: ciPrimary.low * 365,
      ci975_high_ann: ciPrimary.high * 365,
      ci_bonferroni_low_ann: ciBonferroni.low * 365,
      oos_sharpe: sharpe,
      control_rank: rank,
      max_drawdown: dd,
      cost_share: share,
      positive_oos_years: positiveYears,
      is_ok: isOk,
      episodes_oos: o.episodesOos,
      C1: c1,
      C2: c2,
      C3: c3,
      C4: c4,
      C5: c5,
      C6: c6,
      all,
      dsr,
      dsr_family: probabilisticSharpe(o.statOos, familySr0.get(cell.family)!),
      grid: ciBonferroni.low > 0 && c2 && c3 && c4 && c5 && c6 && dsr >= 0.95,
    });
  }
  writeOutput(outDir, 'criteria.csv', toCsv(criteriaRows));

  // ---------------------------------------------------------------- summary
  const oosRow = (id: string) => cellRows.find((r) => r.cell === id && r.period === 'OOS')!;
  const isRow = (id: string) =>
    cellRows.find((r) => r.cell === id && String(r.period).startsWith('IS'))!;
  const ctl = new Map(controlRows.map((r) => [String(r.cell), r]));
  const f = (v: unknown, d = 2) => num(Number(v), d);
  const p = (v: unknown) => pct(Number(v));
  const yn = (v: unknown) => (v ? 'sí' : 'no');
  const lines: string[] = [];
  lines.push('# Sentiment H7 v1 — resumen generado', '');
  lines.push(
    `Celdas: ${cells.length}; semillas: ${seeds}; composite desde ${days[firstFinite(comp)]}, cubos COMP desde ${days[firstFinite(signalRank.COMP)]}, cubos FG desde ${days[firstFinite(signalRank.FG)]}. Sharpe máximo esperado de ${cells.length} nulas (anualizado, sobre el estadístico): ${f(sr0 * Math.sqrt(365))}. Tiempo: ${((Date.now() - started) / 60000).toFixed(1)} min.`,
    '',
  );
  lines.push('## Celdas A (estadístico = rendimiento neto)', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'IS Sharpe',
        'OOS ret',
        'OOS Sharpe [IC 95 %]',
        'Media anual OOS [IC 95 %]',
        'DD',
        'Coste',
        'Episodios OOS',
        'p95 random',
        'Rango',
        'Invertida',
        'B&H',
      ],
      outcomes
        .filter((o) => o.cell.variant === 'A')
        .map((o) => {
          const r = oosRow(o.cell.id);
          const c = ctl.get(o.cell.id)!;
          return [
            o.cell.id,
            f(isRow(o.cell.id).sharpe),
            p(r.total_return),
            `${f(r.sharpe)} [${f(r.sharpe_low)}, ${f(r.sharpe_high)}]`,
            `${p(r.mean_ann)} [${p(r.mean_ann_low)}, ${p(r.mean_ann_high)}]`,
            p(r.max_drawdown),
            p(r.cost_share),
            String(r.episodes),
            f(c.random_p95),
            f(c.rank),
            f(c.inverted_oos_sharpe),
            f(c.buy_and_hold_oos_sharpe),
          ];
        }),
    ),
    '',
  );
  lines.push('## Celdas B (estadístico = filtrada − sin filtro)', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'IS dif. anual',
        'OOS Sharpe',
        'OOS ret',
        'Dif. anual OOS [IC 95 %]',
        'DD',
        'Coste',
        'p95 random',
        'Rango',
        'Invertida (Sharpe / dif.)',
      ],
      outcomes
        .filter((o) => o.cell.variant === 'B')
        .map((o) => {
          const r = oosRow(o.cell.id);
          const c = ctl.get(o.cell.id)!;
          return [
            o.cell.id,
            p(isRow(o.cell.id).stat_mean_ann),
            f(r.sharpe),
            p(r.total_return),
            `${p(r.stat_mean_ann)} [${p(r.stat_mean_ann_low)}, ${p(r.stat_mean_ann_high)}]`,
            p(r.max_drawdown),
            p(r.cost_share),
            f(c.random_p95),
            f(c.rank),
            `${f(c.inverted_oos_sharpe)} / ${p(c.inverted_stat_mean_ann)}`,
          ];
        }),
    ),
    '',
  );
  lines.push('## Referencias', '');
  lines.push(
    markdownTable(
      ['Referencia', 'Periodo', 'Ret', 'Sharpe [IC 95 %]', 'DD', 'Coste'],
      cellRows
        .filter((r) => r.family === 'reference')
        .map((r) => [
          String(r.cell),
          String(r.period),
          p(r.total_return),
          `${f(r.sharpe)} [${f(r.sharpe_low)}, ${f(r.sharpe_high)}]`,
          p(r.max_drawdown),
          p(r.cost_share),
        ]),
    ),
    '',
  );
  lines.push('## Criterios', '');
  lines.push(
    markdownTable(
      [
        'Celda',
        'Media anual OOS',
        'IC 97,5 %',
        'C1/B1',
        'C2/B2',
        'C3/B3',
        'C4/B4',
        'C5/B5',
        'C6',
        'Todos',
        'DSR',
        'DSR familia',
        'HG',
      ],
      criteriaRows.map((r) => [
        `${String(r.cell)}${r.primary ? ' (principal)' : ''}`,
        p(r.stat_mean_ann),
        `[${p(r.ci975_low_ann)}, ${p(r.ci975_high_ann)}]`,
        yn(r.C1),
        yn(r.C2),
        yn(r.C3),
        yn(r.C4),
        yn(r.C5),
        yn(r.C6),
        yn(r.all),
        f(r.dsr, 3),
        f(r.dsr_family, 3),
        yn(r.grid),
      ]),
    ),
    '',
  );
  for (const family of ['A-COMP', 'A-FG', 'B']) {
    const group = criteriaRows.filter((r) => r.family === family);
    const values = group.map((r) => Number(family === 'B' ? r.stat_mean_ann : r.oos_sharpe));
    lines.push(
      `- Mediana ${family} (${family === 'B' ? 'dif. anual OOS' : 'Sharpe OOS'}): ${family === 'B' ? p(quantile(values, 0.5)) : f(quantile(values, 0.5))}; celdas positivas ${values.filter((v) => v > 0).length}/${values.length}.`,
    );
  }
  lines.push('', '## Sensibilidad (OOS, principales)', '');
  lines.push(
    markdownTable(
      ['Escenario', 'Celda', 'Ret', 'Sharpe', 'Media anual', 'Sin filtro Sharpe', 'Dif. anual'],
      sensitivityRows.map((r) => [
        String(r.scenario),
        String(r.cell),
        p(r.oos_total_return),
        f(r.oos_sharpe),
        p(r.oos_mean_ann),
        r.unfiltered_oos_sharpe === '' ? '' : f(r.unfiltered_oos_sharpe),
        r.diff_mean_ann === '' ? '' : p(r.diff_mean_ann),
      ]),
    ),
    '',
  );
  lines.push('## Por año (principales y referencias)', '');
  lines.push(
    markdownTable(
      ['Celda', 'Año', 'Ret', 'Sharpe', 'DD', 'Dif. (B)'],
      yearlyRows
        .filter(
          (r) =>
            [PRIMARY_A, PRIMARY_B, 'ens-1d-LS', 'BH-U12-1x', 'BH-BTC-1x'].includes(
              String(r.cell),
            ) && Number(r.year) >= 2022,
        )
        .map((r) => [
          String(r.cell),
          String(r.year),
          p(r.ret),
          f(r.sharpe),
          p(r.maxDrawdown),
          r.diff_sum === undefined ? '' : p(r.diff_sum),
        ]),
    ),
    '',
  );
  lines.push('## Correlaciones diarias OOS', '');
  lines.push(
    markdownTable(
      ['Celda', 'Neta vs ens', 'Neta vs xs', 'Neta vs BTC', 'Estad. vs ens', 'Estad. vs xs'],
      correlationRows.map((r) => [
        String(r.cell),
        f(r.net_vs_ens),
        f(r.net_vs_xs),
        f(r.net_vs_btc),
        f(r.stat_vs_ens),
        f(r.stat_vs_xs),
      ]),
    ),
    '',
  );
  lines.push('## Cubos', '');
  lines.push(
    markdownTable(
      ['Señal', 'q', 'Periodo', 'Euforia', 'Pánico', 'Neutral', 'Sin dato'],
      bucketRows.map((r) => [
        String(r.signal),
        String(r.q),
        String(r.period),
        String(r.euphoria_days),
        String(r.panic_days),
        String(r.neutral_days),
        String(r.missing_days),
      ]),
    ),
    '',
  );
  lines.push('## Correlación entre rangos de componentes', '');
  lines.push(
    markdownTable(
      ['', ...names],
      componentCorr.map((r) => [String(r.component), ...names.map((k) => f(r[k]))]),
    ),
    '',
  );
  writeOutput(outDir, 'summary.md', `${lines.join('\n')}\n`);
  log(`done in ${((Date.now() - started) / 60000).toFixed(1)} min → ${outDir}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  },
);
