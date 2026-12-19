/**
 * research:backtest:metalabel-study — runs the pre-registered H5 meta-labeling study v1
 * (docs/research/reports/2026-12-metalabeling-h5-v1.md) on cached public data: the frozen
 * `ens-1d-LS` base, the logistic (primary) and boosted-stumps (secondary) meta-models in a
 * purged anchored walk-forward, the controls and the decision criteria. Offline.
 */
import { DEFAULT_CACHE_DIR, loadMetricsDays } from '../data/binance-public';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import {
  type BlockedValue,
  blockBootstrapCi,
  expectedMaxSharpe,
  mean,
  probabilisticSharpe,
  quantile,
  seededRandom,
} from '../lib/stats';
import { DAY_MS } from '../backtest/bars';
import { percentileRank } from '../backtest/controls';
import { loadData, panelAt } from '../backtest/data';
import { type BacktestResult, runBacktest } from '../backtest/engine';
import {
  type PeriodMetrics,
  annualizedSharpe,
  dailyEquity,
  periodMetrics,
  periodReturns,
} from '../backtest/metrics';
import { type Row, markdownTable, num, pct, toCsv, writeOutput } from '../backtest/report';
import { trendStrategy } from '../backtest/strategies';
import { U12 } from '../backtest/frozenCandidates';
import { ENS_1D_LS, candidateFingerprint } from '../backtest/trendCandidate';
import { roundFundingTime } from '../../src/strategies/trend-ensemble/domain/TrendSizing';
import { FEATURE_NAMES, type FeatureInput, type TimedSeries } from './features';
import { type LogisticModel, auc, brier } from './models';
import {
  EMBARGO,
  LOGISTIC_SPEC,
  type ModelSpec,
  STUMPS_SPEC,
  type Sample,
  type WalkForwardResult,
  buildSamples,
  shiftedMultipliers,
  walkForward,
} from './walkforward';

const HELP = `
Usage: npm run research:backtest:metalabel-study -- [options]

Runs the pre-registered H5 meta-labeling study v1 on top of the frozen trend candidate
ens-1d-LS (U12 perpetuals, 2020-01 → 2026-11): L2 logistic (primary) and boosted stumps
(secondary) in a purged + embargoed anchored walk-forward (OOS 2024-01 → 2026-11), with
shuffled-label and random-multiplier controls. Offline: reads the public data cache.

Data (download first if missing):
  S=BTCUSDT,ETHUSDT,BNBUSDT,SOLUSDT,XRPUSDT,ADAUSDT,DOGEUSDT,LINKUSDT,LTCUSDT,AVAXUSDT,DOTUSDT,TRXUSDT
  npm run research:data:download -- --kind klines --interval 1h --monthly --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind fundingRate --symbols $S --from 2020-01-01 --to 2026-11-30
  npm run research:data:download -- --kind metrics --symbols $S --from 2020-09-01 --to 2026-11-30

Options:
  --cache-dir <dir>        public data cache (default research/data/cache/binance-public)
  --out-dir <dir>          outputs (default research/data/cache/reports/metalabel-h5-v1)
  --seeds-shuffle <n>      shuffled-label seeds, logistic (default 200, pre-registered)
  --seeds-shuffle-stumps <n>  shuffled-label seeds, stumps (default 100, pre-registered)
  --seeds-random <n>       random-multiplier seeds per model (default 200, pre-registered)
  --help                   show this help

Outputs: summary.md, models.csv, yearly.csv, folds.csv, coefficients.csv, calibration.csv,
controls.csv, criteria.csv, samples.csv.
`;

const DATA_FROM = '2020-01-01';
const DATA_TO = '2026-11-30';
const OOS: readonly [string, string] = ['2024-01-01', '2026-11-30'];
const IS: readonly [string, string] = ['2020-01-01', '2023-12-31'];
const OOS_FOLDS = [
  '2024-01-01',
  '2024-07-01',
  '2025-01-01',
  '2025-07-01',
  '2026-01-01',
  '2026-07-01',
];
const IS_DIAG_FOLDS = ['2022-01-01', '2022-07-01', '2023-01-01', '2023-07-01'];
const OI_FROM = '2020-09-01';
const BOOT = { iterations: 2000, seed: 1 };

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`);
}

function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (
    let ms = Date.parse(`${from}T00:00:00Z`);
    ms <= Date.parse(`${to}T00:00:00Z`);
    ms += DAY_MS
  ) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

/** Last open-interest snapshot of each cached daily `metrics` file. */
function loadOpenInterest(cacheDir: string, symbol: string): TimedSeries {
  const times: number[] = [];
  const values: number[] = [];
  for (const day of daysOf(OI_FROM, DATA_TO)) {
    const rows = loadMetricsDays(cacheDir, symbol, [day]).filter((r) => r.openInterest > 0);
    const last = rows[rows.length - 1];
    if (!last) continue;
    times.push(last.timeMs);
    values.push(last.openInterest);
  }
  return { timeMs: times, value: values };
}

interface Returns {
  readonly days: readonly string[];
  readonly returns: readonly number[];
}

function returnsOf(result: BacktestResult, from: string, to: string): Returns {
  return periodReturns(dailyEquity(result), from, to);
}

/** Paired month-block bootstrap of Sharpe(a) − Sharpe(b) on aligned daily returns. */
function pairedSharpeDiff(a: Returns, b: Returns): { estimate: number; low: number; high: number } {
  const months = new Map<string, number[]>();
  a.days.forEach((day, i) => {
    if (b.days[i] !== day) throw new Error('unaligned series');
    const key = day.slice(0, 7);
    const list = months.get(key) ?? [];
    list.push(i);
    months.set(key, list);
  });
  const groups = [...months.values()];
  const random = seededRandom(BOOT.seed);
  const samples: number[] = [];
  for (let it = 0; it < BOOT.iterations; it += 1) {
    const ra: number[] = [];
    const rb: number[] = [];
    for (let d = 0; d < groups.length; d += 1) {
      for (const i of groups[Math.floor(random() * groups.length)]) {
        ra.push(a.returns[i]);
        rb.push(b.returns[i]);
      }
    }
    samples.push(annualizedSharpe(ra) - annualizedSharpe(rb));
  }
  return {
    estimate: annualizedSharpe(a.returns) - annualizedSharpe(b.returns),
    low: quantile(samples, 0.025),
    high: quantile(samples, 0.975),
  };
}

function pairedMeanDiff(a: Returns, b: Returns): { estimate: number; low: number; high: number } {
  const blocked: BlockedValue[] = a.days.map((day, i) => ({
    block: day.slice(0, 7),
    value: a.returns[i] - b.returns[i],
  }));
  const ci = blockBootstrapCi(blocked, BOOT);
  return { estimate: ci.estimate * 365, low: ci.low * 365, high: ci.high * 365 };
}

function sharpeIn(result: BacktestResult, from: string, to: string): number {
  return annualizedSharpe(returnsOf(result, from, to).returns);
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir =
    optionValue(argv, '--out-dir') ?? `${__dirname}/../data/cache/reports/metalabel-h5-v1`;
  const seedsShuffle = Number(optionValue(argv, '--seeds-shuffle') ?? '200');
  const seedsShuffleStumps = Number(optionValue(argv, '--seeds-shuffle-stumps') ?? '100');
  const seedsRandom = Number(optionValue(argv, '--seeds-random') ?? '200');

  log(`loading U12 1h klines + funding ${DATA_FROM} → ${DATA_TO}`);
  const data = loadData(cacheDir, U12, DATA_FROM, DATA_TO);
  const panel = panelAt(data, U12, DAY_MS);
  const n = panel.openTimeMs.length;
  if (n < 2000) throw new Error(`panel too short (${n} days): download the data first`);
  log('loading open interest (daily metrics)');
  const openInterest: Record<string, TimedSeries> = {};
  for (const symbol of U12) openInterest[symbol] = loadOpenInterest(cacheDir, symbol);

  const strategy = trendStrategy(ENS_1D_LS.id, ENS_1D_LS.rules, ENS_1D_LS.longOnly);
  const base = {
    panel,
    funding: data.funding,
    strategy,
    sizing: ENS_1D_LS.sizing,
    costs: ENS_1D_LS.costs,
  };
  const weight: Record<string, Float64Array> = {};
  for (const symbol of U12) weight[symbol] = new Float64Array(n);
  const baseResult = runBacktest({
    ...base,
    weightOverlay: (t, w) => {
      for (const symbol of U12) weight[symbol][t] = w[symbol];
    },
  });
  const run = (multipliers: Readonly<Record<string, Float64Array>>): BacktestResult =>
    runBacktest({
      ...base,
      weightOverlay: (t, w) => {
        for (const symbol of U12) w[symbol] *= multipliers[symbol][t];
      },
    });

  const funding: Record<string, TimedSeries> = {};
  for (const symbol of U12) {
    const events = [...data.funding[symbol]]
      .map((e) => ({ timeMs: roundFundingTime(e.timeMs), rate: e.rate }))
      .sort((a, b) => a.timeMs - b.timeMs);
    funding[symbol] = { timeMs: events.map((e) => e.timeMs), value: events.map((e) => e.rate) };
  }
  const input: FeatureInput = {
    symbols: U12,
    btcSymbol: 'BTCUSDT',
    closeTimeMs: Float64Array.from(panel.openTimeMs, (o) => o + DAY_MS),
    open: Object.fromEntries(U12.map((s) => [s, panel.series[s].open])),
    close: Object.fromEntries(U12.map((s) => [s, panel.series[s].close])),
    firstIndex: Object.fromEntries(U12.map((s) => [s, panel.series[s].firstIndex])),
    funding,
    openInterest,
    signal: baseResult.signals,
    weight,
  };
  const indexOfDecision = (day: string): number =>
    Math.round((Date.parse(`${day}T00:00:00Z`) - DAY_MS - panel.openTimeMs[0]) / DAY_MS);
  const endT = n - 2;
  const samples = buildSamples(input, 0, endT);
  const oosFolds = OOS_FOLDS.map(indexOfDecision);
  const isFolds = IS_DIAG_FOLDS.map(indexOfDecision);
  const oosStart = oosFolds[0];
  const isEnd = oosStart - 1;
  const dayOfT = (t: number): string =>
    new Date(input.closeTimeMs[t] - 1).toISOString().slice(0, 10);
  log(`${samples.length} samples; OOS decisions from ${dayOfT(oosStart)} (t=${oosStart})`);

  // Sample sizes.
  const labelled = (from: number, to: number): Sample[] =>
    samples.filter((s) => s.t >= from && s.t <= to && s.label !== undefined);
  const isLabelled = labelled(0, isEnd);
  const oosLabelled = labelled(oosStart, endT);
  const posRate = (list: Sample[]): number => mean(list.map((s) => s.label!.y));
  const missingOi = (list: Sample[]): number =>
    mean(list.map((s) => (Number.isFinite(s.x[8]) ? 0 : 1)));

  // Main models.
  const specs: readonly { id: string; spec: ModelSpec; shuffleSeeds: number }[] = [
    { id: 'logistic', spec: LOGISTIC_SPEC, shuffleSeeds: seedsShuffle },
    { id: 'stumps', spec: STUMPS_SPEC, shuffleSeeds: seedsShuffleStumps },
  ];
  const baseOos = periodMetrics(baseResult, OOS[0], OOS[1], BOOT);
  const baseIs = periodMetrics(baseResult, IS[0], IS[1], BOOT);
  const baseOosR = returnsOf(baseResult, OOS[0], OOS[1]);

  const ones: Record<string, Float64Array> = {};
  for (const symbol of U12) ones[symbol] = new Float64Array(n).fill(1);
  const onesResult = run(ones);
  const alwaysOneIdentical = onesResult.equity.every((v, i) => v === baseResult.equity[i]);
  log(`always-1 identical to base: ${alwaysOneIdentical}`);

  const modelRows: Row[] = [];
  const yearlyRows: Row[] = [];
  const foldRows: Row[] = [];
  const coefRows: Row[] = [];
  const calibrationRows: Row[] = [];
  const controlRows: Row[] = [];
  const criteriaRows: Row[] = [];
  const summary: string[] = [];
  const years = ['2024', '2025', '2026'];
  const yearReturns = (r: Returns, year: string): Returns => {
    const idx = r.days.map((d, i) => (d.startsWith(year) ? i : -1)).filter((i) => i >= 0);
    return { days: idx.map((i) => r.days[i]), returns: idx.map((i) => r.returns[i]) };
  };
  const metricsRowOf = (id: string, period: string, m: PeriodMetrics, extra: Row = {}): Row => ({
    model: id,
    period,
    totalReturn: m.totalReturn,
    cagr: m.cagr,
    vol: m.annualVol,
    sharpe: m.sharpe,
    sharpeLow: m.sharpeCi.low,
    sharpeHigh: m.sharpeCi.high,
    maxDrawdown: m.drawdown.maxDrawdown,
    turnover: m.annualTurnover,
    avgGross: m.avgGrossExposure,
    costShare: m.costShareOfGross,
    fees: m.costs.fees,
    slippage: m.costs.slippage,
    funding: m.costs.funding,
    ...extra,
  });
  modelRows.push(metricsRowOf('base', 'IS', baseIs), metricsRowOf('base', 'OOS', baseOos));

  const sharpes: Record<string, number> = {};
  const metaReturns: Record<string, Returns> = {};
  for (const { id, spec, shuffleSeeds } of specs) {
    log(`walk-forward ${id}`);
    const wf: WalkForwardResult = walkForward(spec, samples, U12, n, oosFolds, endT);
    const result = run(wf.multipliers);
    const oos = periodMetrics(result, OOS[0], OOS[1], BOOT);
    const oosR = returnsOf(result, OOS[0], OOS[1]);
    metaReturns[id] = oosR;
    sharpes[id] = oos.sharpe;
    const dSharpe = pairedSharpeDiff(oosR, baseOosR);
    const dMean = pairedMeanDiff(oosR, baseOosR);
    const preds = wf.predictions.filter((p) => p.sample.label !== undefined);
    const p = preds.map((x) => x.p);
    const y = preds.map((x) => x.sample.label!.y);
    const mCounts = [0, 0.5, 1].map(
      (m) => wf.predictions.filter((x) => x.m === m).length / wf.predictions.length,
    );
    const avgM = mean(wf.predictions.map((x) => x.m));
    // Net label by multiplier bucket (OOS).
    const netBy = [0, 0.5, 1].map((m) =>
      mean(preds.filter((x) => x.m === m).map((x) => x.sample.label!.net)),
    );
    modelRows.push(
      metricsRowOf(id, 'OOS', oos, {
        dSharpe: dSharpe.estimate,
        dSharpeLow: dSharpe.low,
        dSharpeHigh: dSharpe.high,
        dMeanAnnual: dMean.estimate,
        dMeanLow: dMean.low,
        dMeanHigh: dMean.high,
        auc: auc(p, y),
        brier: brier(p, y),
        brierConstant: brier(
          p.map(() => mean(y)),
          y,
        ),
        share0: mCounts[0],
        share05: mCounts[1],
        share1: mCounts[2],
        avgMultiplier: avgM,
        netLabelM0: netBy[0],
        netLabelM05: netBy[1],
        netLabelM1: netBy[2],
      }),
    );
    for (const year of years) {
      const ym = yearReturns(oosR, year);
      const yb = yearReturns(baseOosR, year);
      const total = (r: Returns): number => r.returns.reduce((acc, x) => acc * (1 + x), 1) - 1;
      yearlyRows.push({
        model: id,
        year,
        days: ym.days.length,
        baseReturn: total(yb),
        metaReturn: total(ym),
        baseSharpe: annualizedSharpe(yb.returns),
        metaSharpe: annualizedSharpe(ym.returns),
        dSharpe: annualizedSharpe(ym.returns) - annualizedSharpe(yb.returns),
      });
    }
    wf.folds.forEach((fold, k) => {
      foldRows.push({
        model: id,
        fold: k + 1,
        testFrom: dayOfT(fold.t0),
        testTo: dayOfT(fold.t1 - 1),
        trainSamples: fold.trainSize,
        trainPositiveRate: fold.trainPositiveRate,
        lastTrainLabelEnd: dayOfT(fold.lastTrainLabelEnd),
        gapBars: fold.t0 + 1 - fold.lastTrainLabelEnd,
        cell: fold.cell,
        innerLogLoss: fold.innerLosses.map((l) => l.toFixed(5)).join(' / '),
        q33: fold.thresholds.low,
        q67: fold.thresholds.high,
        testSamples: wf.predictions.filter((x) => x.fold === k).length,
      });
      if (id === 'logistic') {
        const model = fold.model as LogisticModel;
        coefRows.push({
          fold: k + 1,
          lambda: fold.cell,
          intercept: model.intercept,
          ...Object.fromEntries(FEATURE_NAMES.map((name, j) => [name, model.coefficients[j]])),
        });
      }
    });
    const sorted = [...preds].sort((a, b) => a.p - b.p);
    for (let d = 0; d < 10; d += 1) {
      const bucket = sorted.slice(
        Math.floor((d * sorted.length) / 10),
        Math.floor(((d + 1) * sorted.length) / 10),
      );
      calibrationRows.push({
        model: id,
        decile: d + 1,
        n: bucket.length,
        meanP: mean(bucket.map((x) => x.p)),
        positiveRate: mean(bucket.map((x) => x.sample.label!.y)),
        meanNetLabel: mean(bucket.map((x) => x.sample.label!.net)),
      });
    }

    log(`${id}: OOS Sharpe ${num(oos.sharpe)} vs base ${num(baseOos.sharpe)}; controls…`);
    const shuffleSharpes: number[] = [];
    for (let seed = 1; seed <= shuffleSeeds; seed += 1) {
      const control = walkForward(spec, samples, U12, n, oosFolds, endT, { shuffleSeed: seed });
      const value = sharpeIn(run(control.multipliers), OOS[0], OOS[1]);
      shuffleSharpes.push(value);
      controlRows.push({ model: id, control: 'shuffledLabels', seed, sharpe: value });
      if (seed % 25 === 0) log(`  ${id} shuffled ${seed}/${shuffleSeeds}`);
    }
    const randomSharpes: number[] = [];
    for (let seed = 1; seed <= seedsRandom; seed += 1) {
      const shifted = shiftedMultipliers(wf.multipliers, U12, oosStart, endT, 7919 * seed);
      const value = sharpeIn(run(shifted), OOS[0], OOS[1]);
      randomSharpes.push(value);
      controlRows.push({ model: id, control: 'randomMultipliers', seed, sharpe: value });
    }
    const shufflePct = percentileRank(oos.sharpe, shuffleSharpes);
    const randomPct = percentileRank(oos.sharpe, randomSharpes);

    // IS diagnostic walk-forward (2022–2023), no decision.
    const isWf = walkForward(
      spec,
      samples.filter((s) => s.t <= isEnd),
      U12,
      n,
      isFolds,
      isEnd,
    );
    const isResult = run(isWf.multipliers);
    const isFrom = '2022-01-01';
    const isMeta = returnsOf(isResult, isFrom, IS[1]);
    const isBase = returnsOf(baseResult, isFrom, IS[1]);
    const isDiff = pairedSharpeDiff(isMeta, isBase);

    // Criteria.
    const yearly = yearlyRows.filter((r) => r.model === id);
    const positiveYears = yearly.filter((r) => (r.dSharpe as number) > 0).length;
    const bestYear = [...yearly].sort((a, b) => (b.dSharpe as number) - (a.dSharpe as number))[0]
      .year as string;
    const exBestMeta = oosR.days
      .map((d, i) => (d.startsWith(bestYear) ? Number.NaN : oosR.returns[i]))
      .filter(Number.isFinite);
    const exBestBase = baseOosR.days
      .map((d, i) => (d.startsWith(bestYear) ? Number.NaN : baseOosR.returns[i]))
      .filter(Number.isFinite);
    const exBestDiff = annualizedSharpe(exBestMeta) - annualizedSharpe(exBestBase);
    const shufP95 = quantile(shuffleSharpes, 0.95);
    const randP95 = quantile(randomSharpes, 0.95);
    const criteria = [
      {
        id: 'M1',
        pass: dSharpe.low > 0,
        value: `ΔSharpe ${num(dSharpe.estimate)} [${num(dSharpe.low)}, ${num(dSharpe.high)}]`,
      },
      {
        id: 'M2',
        pass: oos.sharpe >= shufP95,
        value: `Sharpe ${num(oos.sharpe)} vs p95 ${num(shufP95)} (rango ${num(shufflePct, 3)})`,
      },
      {
        id: 'M3',
        pass: oos.sharpe >= randP95,
        value: `Sharpe ${num(oos.sharpe)} vs p95 ${num(randP95)} (rango ${num(randomPct, 3)})`,
      },
      {
        id: 'M4',
        pass: oos.drawdown.maxDrawdown <= baseOos.drawdown.maxDrawdown,
        value: `DD ${pct(oos.drawdown.maxDrawdown)} vs base ${pct(baseOos.drawdown.maxDrawdown)}`,
      },
      {
        id: 'M5',
        pass: positiveYears >= 2 && exBestDiff > 0,
        value: `años con ΔSharpe > 0: ${positiveYears}/3; sin ${bestYear}: ΔSharpe ${num(exBestDiff)}`,
      },
    ];
    for (const c of criteria)
      criteriaRows.push({ model: id, criterion: c.id, pass: c.pass, value: c.value });
    const T = oosR.returns.length;
    const srDaily = oos.sharpe / Math.sqrt(365);
    const dsr = (trials: number): number =>
      probabilisticSharpe(oosR.returns, expectedMaxSharpe(trials, 1 / T));
    summary.push(
      `## ${id}`,
      '',
      `- OOS Sharpe ${num(oos.sharpe)} [${num(oos.sharpeCi.low)}, ${num(oos.sharpeCi.high)}] vs base ${num(baseOos.sharpe)}; total ${pct(oos.totalReturn)} vs ${pct(baseOos.totalReturn)}; DD ${pct(oos.drawdown.maxDrawdown)} vs ${pct(baseOos.drawdown.maxDrawdown)}`,
      `- ΔSharpe pareado ${num(dSharpe.estimate)} [${num(dSharpe.low)}, ${num(dSharpe.high)}]; Δmedia anual ${pct(dMean.estimate)} [${pct(dMean.low)}, ${pct(dMean.high)}]`,
      `- Etiquetas barajadas: mediana ${num(quantile(shuffleSharpes, 0.5))}, p95 ${num(shufP95)}, rango ${num(shufflePct, 3)} (${shuffleSeeds} semillas)`,
      `- Multiplicadores al azar: mediana ${num(quantile(randomSharpes, 0.5))}, p95 ${num(randP95)}, rango ${num(randomPct, 3)} (${seedsRandom} semillas)`,
      `- AUC ${num(auc(p, y), 3)}, Brier ${num(brier(p, y), 4)} (constante ${num(
        brier(
          p.map(() => mean(y)),
          y,
        ),
        4,
      )}); m=0/0,5/1: ${mCounts.map((v) => pct(v)).join(' / ')}; m medio ${num(avgM, 3)}`,
      `- Neto medio de la etiqueta por m (0/0,5/1): ${netBy.map((v) => pct(v, 2)).join(' / ')}`,
      `- Rotación ${num(oos.annualTurnover, 1)}× vs base ${num(baseOos.annualTurnover, 1)}×; exposición bruta ${num(oos.avgGrossExposure, 2)} vs ${num(baseOos.avgGrossExposure, 2)}`,
      `- IS diagnóstico 2022–2023: Sharpe meta ${num(annualizedSharpe(isMeta.returns))} vs base ${num(annualizedSharpe(isBase.returns))}; ΔSharpe ${num(isDiff.estimate)} [${num(isDiff.low)}, ${num(isDiff.high)}]`,
      `- Sharpe diario ${num(srDaily, 4)}; Sharpe deflactado (var 1/T) N=2: ${num(dsr(2), 3)}, N=28: ${num(dsr(28), 3)}; PSR ${num(oos.psr, 3)}`,
      ...criteria.map((c) => `- ${c.id}: ${c.pass ? 'CUMPLE' : 'NO CUMPLE'} — ${c.value}`),
      '',
    );
  }

  const header = [
    '# H5 meta-labeling v1 — resumen',
    '',
    `- Huella de la base: ${candidateFingerprint(ENS_1D_LS)}; "siempre 1" idéntico a la base: ${alwaysOneIdentical}`,
    `- Panel ${dayOfT(0)} → ${dayOfT(n - 1)} (${n} días); horizonte 10, embargo ${EMBARGO}`,
    `- Muestras (símbolo × día con posición): ${samples.length}; con etiqueta IS 2020–2023: ${isLabelled.length} (positivos ${pct(posRate(isLabelled))}, sin OI ${pct(missingOi(isLabelled))}); OOS: ${oosLabelled.length} (positivos ${pct(posRate(oosLabelled))}, sin OI ${pct(missingOi(oosLabelled))})`,
    `- Base OOS: Sharpe ${num(baseOos.sharpe)} [${num(baseOos.sharpeCi.low)}, ${num(baseOos.sharpeCi.high)}], total ${pct(baseOos.totalReturn)}, DD ${pct(baseOos.drawdown.maxDrawdown)}; IS Sharpe ${num(baseIs.sharpe)}`,
    '',
  ];
  const criteriaTable = markdownTable(
    ['Modelo', 'Criterio', 'Cumple', 'Valor'],
    criteriaRows.map((r) => [
      String(r.model),
      String(r.criterion),
      r.pass ? 'sí' : 'no',
      String(r.value),
    ]),
  );
  writeOutput(outDir, 'summary.md', [...header, ...summary, criteriaTable, ''].join('\n'));
  writeOutput(outDir, 'models.csv', toCsv(modelRows));
  writeOutput(outDir, 'yearly.csv', toCsv(yearlyRows));
  writeOutput(outDir, 'folds.csv', toCsv(foldRows));
  writeOutput(outDir, 'coefficients.csv', toCsv(coefRows));
  writeOutput(outDir, 'calibration.csv', toCsv(calibrationRows));
  writeOutput(outDir, 'controls.csv', toCsv(controlRows));
  writeOutput(outDir, 'criteria.csv', toCsv(criteriaRows));
  writeOutput(
    outDir,
    'samples.csv',
    toCsv([
      {
        period: 'IS',
        labelled: isLabelled.length,
        positiveRate: posRate(isLabelled),
        missingOi: missingOi(isLabelled),
      },
      {
        period: 'OOS',
        labelled: oosLabelled.length,
        positiveRate: posRate(oosLabelled),
        missingOi: missingOi(oosLabelled),
      },
    ]),
  );
  process.stdout.write([...header, ...summary, criteriaTable].join('\n') + '\n');
  log(`outputs in ${outDir}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exit(1);
  },
);
