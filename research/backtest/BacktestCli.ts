/**
 * research:backtest — run one candle strategy on cached public data with costs, funding,
 * volatility targeting and built-in controls. Offline; download the data first.
 */
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { intervalMs } from './bars';
import {
  firstActiveIndex,
  percentileRank,
  randomControlStrategy,
  signFlipStrategy,
} from './controls';
import { loadData, panelAt, barsPerDay } from './data';
import { type SizingConfig, type Strategy, runBacktest } from './engine';
import {
  annualizedSharpe,
  dailyEquity,
  periodMetrics,
  periodReturns,
  yearlyBreakdown,
} from './metrics';
import {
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
Usage: npm run research:backtest -- --rules <list> --symbols <A,B> --from <day> --to <day> [options]

Backtests a candle strategy on public Binance USD-M data from the local cache (1h
monthly klines resampled to --interval, plus fundingRate). Signals are computed at the
bar close and executed at the next bar open. Offline.

Strategy:
  --rules <list>         comma-separated rules, lengths in DAYS (converted to bars):
                           tsmom:<L>            sign of the L-day return
                           donchian:<N>:<M>     breakout of N-day channel, exit on M-day channel
                           ema:<F>:<S>          EMA(F) vs EMA(S)
                           buyhold              always long (benchmark)
                         several rules = their average (ensemble)
  --long-only            clip short signals to flat
  --interval <i>         1h | 4h | 1d (default 1d)

Data and periods:
  --symbols <list>       e.g. BTCUSDT,ETHUSDT (required)
  --from / --to <day>    data range, YYYY-MM-DD (required)
  --periods <list>       report periods name:from:to,… (default: whole range)
  --cache-dir <dir>      public data cache (default research/data/cache/binance-public)

Costs (bps per side of traded notional):
  --fee-bps <x>          taker fee (default 5; no rebates)
  --slippage-bps <x>     slippage (default 3)
  --slippage-vol-coef <x> extra slippage = coef × per-bar volatility in bps (default 0)
  --funding-mult <x>     funding multiplier, 0 ignores funding (default 1)

Sizing:
  --sizing <vol|fixed>   vol: inverse-vol weights scaled to --target-vol (default);
                         fixed: signal = weight (notional / equity)
  --target-vol <x>       annualized portfolio volatility target (default 0.2)
  --vol-lookback-days <n> trailing window for vol/covariance (default 60)
  --no-portfolio-scaling only per-position inverse vol (targetVol / σ / N)
  --max-leverage <x>     max gross leverage (default 2; hard limit 3)
  --band <x>             no-trade band, fraction of the current notional (default 0.25)

Controls and output:
  --controls <n>         random-control seeds (default 0); also runs the sign flip
  --out-dir <dir>        outputs (default research/data/cache/reports/backtest)
  --name <name>          output file prefix (default backtest)
  --help                 show this help

Example:
  npm run research:backtest -- --rules tsmom:60 --symbols BTCUSDT,ETHUSDT --from 2020-01-01 --to 2026-11-30 \\
    --periods IS:2020-01-01:2023-12-31,OOS:2024-01-01:2026-11-30 --controls 50
`;

function parseRules(text: string, bpd: number): TrendRule[] | 'buyhold' {
  const rules: TrendRule[] = [];
  for (const token of text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [kind, a, b] = token.split(':');
    if (kind === 'buyhold') return 'buyhold';
    if (kind === 'tsmom') rules.push({ kind, lookback: Number(a) * bpd });
    else if (kind === 'donchian')
      rules.push({ kind, entry: Number(a) * bpd, exit: Number(b) * bpd });
    else if (kind === 'ema') rules.push({ kind, fast: Number(a) * bpd, slow: Number(b) * bpd });
    else throw new Error(`unknown rule "${token}"`);
  }
  if (rules.length === 0) throw new Error('--rules is required');
  return rules;
}

async function main(argv: readonly string[]): Promise<number> {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const symbols = (optionValue(argv, '--symbols') ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const from = optionValue(argv, '--from');
  const to = optionValue(argv, '--to');
  if (symbols.length === 0 || !from || !to)
    throw new Error('--symbols, --from and --to are required');
  const interval = intervalMs(optionValue(argv, '--interval') ?? '1d');
  const bpd = barsPerDay(interval);
  const longOnly = argv.includes('--long-only');
  const parsed = parseRules(optionValue(argv, '--rules') ?? '', bpd);
  const name = optionValue(argv, '--name') ?? 'backtest';
  const strategy: Strategy =
    parsed === 'buyhold'
      ? buyAndHold(name, symbols, 1, false)
      : trendStrategy(name, parsed, longOnly);
  const sizingMode = optionValue(argv, '--sizing') ?? 'vol';
  const sizing: Partial<SizingConfig> = {
    mode: sizingMode === 'fixed' ? 'fixed' : 'volTarget',
    targetVol: Number(optionValue(argv, '--target-vol') ?? '0.2'),
    volLookbackBars: Number(optionValue(argv, '--vol-lookback-days') ?? '60') * bpd,
    covarianceEveryBars: Math.max(1, Math.round(bpd)),
    portfolioScaling: !argv.includes('--no-portfolio-scaling'),
    maxGrossLeverage: Number(optionValue(argv, '--max-leverage') ?? '2'),
    rebalanceBand: Number(optionValue(argv, '--band') ?? '0.25'),
  };
  const costs = {
    takerFeeBps: Number(optionValue(argv, '--fee-bps') ?? '5'),
    slippageBps: Number(optionValue(argv, '--slippage-bps') ?? '3'),
    slippageVolCoef: Number(optionValue(argv, '--slippage-vol-coef') ?? '0'),
    fundingMultiplier: Number(optionValue(argv, '--funding-mult') ?? '1'),
  };
  const periods = (optionValue(argv, '--periods') ?? `ALL:${from}:${to}`).split(',').map((p) => {
    const [label, start, end] = p.split(':');
    return { label, start, end };
  });
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir = optionValue(argv, '--out-dir') ?? `${__dirname}/../data/cache/reports/backtest`;
  const seeds = Number(optionValue(argv, '--controls') ?? '0');

  const data = loadData(cacheDir, symbols, from, to);
  const panel = panelAt(data, symbols, interval);
  const run = (s: Strategy) =>
    runBacktest({ panel, funding: data.funding, strategy: s, costs, sizing });
  const result = run(strategy);

  const rows = periods.map((p) => ({
    period: p.label,
    ...metricsRow(periodMetrics(result, p.start, p.end)),
  }));
  writeOutput(outDir, `${name}-metrics.csv`, toCsv(rows));
  writeOutput(outDir, `${name}-equity.csv`, equityCsv(result));
  writeOutput(outDir, `${name}-trades.csv`, tradesCsv(result));
  writeOutput(outDir, `${name}-yearly.csv`, toCsv(yearlyBreakdown(result)));

  const lines = [
    `# ${name}`,
    '',
    `Símbolos: ${symbols.join(', ')}; intervalo ${optionValue(argv, '--interval') ?? '1d'}.`,
    '',
  ];
  lines.push(
    markdownTable(
      [
        'Periodo',
        'Total',
        'CAGR',
        'Vol',
        'Sharpe [IC]',
        'Max DD',
        'Costes/bruto',
        'Ops',
        'Expectativa/op [IC] (% equity)',
      ],
      periods.map((p) => {
        const m = periodMetrics(result, p.start, p.end);
        const e = m.trades.expectancy;
        return [
          p.label,
          pct(m.totalReturn),
          pct(m.cagr),
          pct(m.annualVol),
          ci(m.sharpe, m.sharpeCi.low, m.sharpeCi.high),
          pct(m.drawdown.maxDrawdown),
          pct(m.costShareOfGross, 0),
          String(m.trades.trades),
          ci(e.estimate * 100, e.low * 100, e.high * 100, 3),
        ];
      }),
    ),
  );
  if (seeds > 0 && parsed !== 'buyhold') {
    const first = firstActiveIndex(result.signals);
    const controlRows: Record<string, number>[] = [];
    for (let seed = 1; seed <= seeds; seed += 1) {
      const control = run(randomControlStrategy(name, result.signals, first, seed, longOnly));
      const series = dailyEquity(control);
      const row: Record<string, number> = { seed };
      for (const p of periods)
        row[`sharpe_${p.label}`] = annualizedSharpe(periodReturns(series, p.start, p.end).returns);
      controlRows.push(row);
    }
    writeOutput(outDir, `${name}-controls.csv`, toCsv(controlRows));
    const flip = run(signFlipStrategy(name, result.signals));
    lines.push('', '## Controles', '');
    lines.push(
      markdownTable(
        ['Periodo', 'Sharpe', 'Rango vs RANDOM', 'SIGN_FLIP Sharpe'],
        periods.map((p) => {
          const sharpe = periodMetrics(result, p.start, p.end, { iterations: 1 }).sharpe;
          const rank = percentileRank(
            sharpe,
            controlRows.map((r) => r[`sharpe_${p.label}`]),
          );
          return [
            p.label,
            num(sharpe),
            num(rank, 3),
            num(periodMetrics(flip, p.start, p.end, { iterations: 1 }).sharpe),
          ];
        }),
      ),
    );
  }
  const path = writeOutput(outDir, `${name}.md`, `${lines.join('\n')}\n`);
  process.stdout.write(`${lines.join('\n')}\n\nwritten: ${path}\n`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 2;
  },
);
