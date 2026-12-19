/**
 * research:search:screen — stage 1 of the broad search v1: in-sample-only screening of
 * the 57 pre-registered cells (docs/research/reports/2026-12-broad-search-v1-prereg.md).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CACHE_DIR } from '../data/binance-public';
import { optionValue, printHelp, wantsHelp } from '../shared/cli';
import { CachedDataset } from './dataset';
import { CELLS, DECLARED_CELLS, U12 } from './families';
import {
  type CellStats,
  type GateResult,
  IS_FROM,
  IS_TO,
  applyGate,
  assertInSample,
  cellStats,
  controlMeans,
} from './screening';

const HELP = `
Usage: npm run research:search:screen -- [options]

Stage 1 of the pre-registered broad search v1: runs the 57 declared cells (15 families) on
the IN-SAMPLE period only (${IS_FROM} → ${IS_TO}), computes the gross mean per trade with a
day/week-block bootstrap CI, the cluster-robust one-sided p-value, Holm over all 57 cells,
matched random controls and the pre-registered gate (a) Holm, (b) >= p95 of controls,
(c) gross >= 1.5 x taker round trip, (d) >= 2 of 4 years positive.

The out-of-sample period (2024-01 → 2026-11) is refused: any --to after ${IS_TO} is an error
and no 2024+ archive is ever read. Offline: reads the public cache only (download first, see
docs/research/reports/2026-12-broad-search-v1-screening.md).

Options:
  --from <YYYY-MM-DD>   first day (default ${IS_FROM}; cannot be earlier)
  --to <YYYY-MM-DD>     last day (default ${IS_TO}; cannot be later)
  --families <list>     subset of families, e.g. F1,F5 (default all; Holm still uses 57 cells,
                        missing cells count as p = 1)
  --cells <list>        subset of cell ids (same Holm rule)
  --seeds <n>           random-control seeds per cell (default 200)
  --cache-dir <dir>     public archive cache (default research/data/cache/binance-public)
  --out-dir <dir>       output folder (default research/data/cache/reports/broad-search-v1)
  --help                show this help
`;

function fmt(x: number, digits = 1): string {
  return Number.isFinite(x) ? x.toFixed(digits) : 'n/a';
}

function fmtP(p: number): string {
  if (!Number.isFinite(p)) return 'n/a';
  return p < 1e-4 ? p.toExponential(1) : p.toFixed(4);
}

function failed(r: GateResult): string {
  const out: string[] = [];
  if (!r.passA) out.push('a');
  if (!r.passB) out.push('b');
  if (!r.passC) out.push('c');
  if (!r.passD) out.push('d');
  return out.length === 0 ? 'PASA' : `FALLA (${out.join(',')})`;
}

export function markdownTable(results: readonly GateResult[]): string {
  const header =
    '| Celda | Ops | Media bruta (bps) | IC 95 % | p | p Holm | Pctl. controles | p95 controles | Coste (bps) | Múltiplo | Años + | Resultado |\n' +
    '|-------|----:|------------------:|---------|--:|-------:|----------------:|--------------:|------------:|---------:|-------:|-----------|\n';
  const rows = results.map(
    (r) =>
      `| ${r.id} | ${r.trades} | ${fmt(r.meanBps, 2)} | [${fmt(r.ciLow, 2)}; ${fmt(r.ciHigh, 2)}] | ${fmtP(r.pOneSided)} | ${fmtP(r.pHolm)} | ${fmt(r.controlPercentile * 100, 1)} % | ${fmt(r.controlP95, 2)} | ${fmt(r.costBps, 1)}${r.makerCostBps !== undefined ? ` (maker ${r.makerCostBps})` : ''} | ${fmt(r.costMultiple, 2)} | ${r.positiveYears}/4 | ${failed(r)} |`,
  );
  return header + rows.join('\n') + '\n';
}

function csv(results: readonly GateResult[]): string {
  const cols = [
    'id',
    'family',
    'trades',
    'blocks',
    'meanBps',
    'ciLow',
    'ciHigh',
    'z',
    'pOneSided',
    'pHolm',
    'controlPercentile',
    'controlP95',
    'costBps',
    'avgTurnover',
    'costMultiple',
    'positiveYears',
    'meanHoldingHours',
    'y2020',
    'y2021',
    'y2022',
    'y2023',
    'passA',
    'passB',
    'passC',
    'passD',
    'pass',
  ];
  const lines = results.map((r) =>
    [
      r.id,
      r.family,
      r.trades,
      r.blocks,
      r.meanBps,
      r.ciLow,
      r.ciHigh,
      r.z,
      r.pOneSided,
      r.pHolm,
      r.controlPercentile,
      r.controlP95,
      r.costBps,
      r.avgTurnover,
      r.costMultiple,
      r.positiveYears,
      r.meanHoldingHours,
      r.yearMeans['2020'],
      r.yearMeans['2021'],
      r.yearMeans['2022'],
      r.yearMeans['2023'],
      r.passA,
      r.passB,
      r.passC,
      r.passD,
      r.pass,
    ].join(','),
  );
  return [cols.join(','), ...lines].join('\n') + '\n';
}

function main(argv: readonly string[]): number {
  if (wantsHelp(argv)) {
    printHelp(HELP);
    return 0;
  }
  const from = optionValue(argv, '--from') ?? IS_FROM;
  const to = optionValue(argv, '--to') ?? IS_TO;
  const { fromMs, endMs } = assertInSample(from, to);
  const families = optionValue(argv, '--families')
    ?.split(',')
    .map((s) => s.trim());
  const cellIds = optionValue(argv, '--cells')
    ?.split(',')
    .map((s) => s.trim());
  const seeds = Number(optionValue(argv, '--seeds') ?? '200');
  if (!Number.isInteger(seeds) || seeds < 1) throw new Error('--seeds must be a positive integer');
  const cacheDir = optionValue(argv, '--cache-dir') ?? DEFAULT_CACHE_DIR;
  const outDir =
    optionValue(argv, '--out-dir') ??
    join(__dirname, '..', 'data', 'cache', 'reports', 'broad-search-v1');
  if (CELLS.length !== DECLARED_CELLS)
    throw new Error('cell grid differs from the pre-registration');
  const cells = CELLS.filter(
    (c) => (!families || families.includes(c.family)) && (!cellIds || cellIds.includes(c.id)),
  );
  if (cells.length === 0) throw new Error('no cell selected');

  const data = new CachedDataset(cacheDir, U12, fromMs, endMs);
  const stats: CellStats[] = [];
  for (const cell of cells) {
    const started = Date.now();
    const run = cell.run(data);
    const controls = controlMeans(data, cell, run, seeds);
    const s = cellStats(cell, run, controls);
    stats.push(s);
    process.stderr.write(
      `${cell.id.padEnd(16)} n=${String(s.trades).padStart(7)} mean=${fmt(s.meanBps, 2).padStart(7)} bps ` +
        `p=${fmtP(s.pOneSided)} pctl=${fmt(s.controlPercentile * 100, 1)}% (${((Date.now() - started) / 1000).toFixed(1)} s)\n`,
    );
  }
  const results = applyGate(stats, DECLARED_CELLS);
  mkdirSync(outDir, { recursive: true });
  const meta = {
    study: 'broad-search-v1 stage 1 (in-sample screening)',
    from,
    to,
    seeds,
    declaredCells: DECLARED_CELLS,
    evaluatedCells: results.length,
    survivors: results.filter((r) => r.pass).map((r) => r.id),
  };
  writeFileSync(join(outDir, 'screening.json'), JSON.stringify({ meta, results }, null, 2));
  writeFileSync(join(outDir, 'screening.csv'), csv(results));
  writeFileSync(join(outDir, 'screening.md'), markdownTable(results));
  process.stdout.write(markdownTable(results));
  process.stdout.write(
    `\n${results.length}/${DECLARED_CELLS} cells evaluated; survivors: ${meta.survivors.length === 0 ? 'none' : meta.survivors.join(', ')}\n` +
      `Outputs: ${outDir}/screening.{json,csv,md}\n`,
  );
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

export { main };
