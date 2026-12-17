import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DAY_MS } from '../domain/TrendBars';
import { TrendEnsembleStrategy } from '../domain/TrendEnsembleStrategy';
import { TrendEnsembleShadow } from './TrendEnsembleShadow';
import { TrendMarketDataSource } from './TrendMarketDataSource';
import { TrendPaperStore } from './TrendPaperStore';
import {
  FakeTrendPort,
  recordingLogger,
  syntheticTrendMarket,
} from '../../../testing/trendEnsembleFixtures';

const FROM = Date.parse('2024-01-01T00:00:00Z');
const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];
const DELAY = 120_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(
  options: { symbols?: string[]; equity?: number; dir?: string; port?: FakeTrendPort } = {},
) {
  const dir = options.dir ?? mkdtempSync(path.join(tmpdir(), 'trend-shadow-'));
  if (!options.dir) dirs.push(dir);
  const port =
    options.port ??
    new FakeTrendPort(syntheticTrendMarket({ symbols: SYMBOLS, fromMs: FROM, days: 260 }));
  const logger = recordingLogger();
  const symbols = options.symbols ?? SYMBOLS;
  const shadow = new TrendEnsembleShadow({
    strategy: new TrendEnsembleStrategy(),
    source: new TrendMarketDataSource({
      pageDelayMs: 0,
      port,
      dir: path.join(dir, 'market'),
      symbols,
      anchorMs: FROM,
      logger,
    }),
    store: new TrendPaperStore(dir),
    clock: port,
    symbols,
    paperEquityUsdt: options.equity ?? 10_000,
    rebalanceDelayMs: DELAY,
    logger,
  });
  return { dir, port, logger, shadow, store: new TrendPaperStore(dir) };
}

const day = (index: number) => FROM + index * DAY_MS;
/** Server time right after the delay that follows the close of day `index`. */
const afterClose = (index: number) => day(index + 1) + DELAY + 1;

describe('TrendEnsembleShadow', () => {
  it('starts the paper portfolio at the latest daily close and logs every step', async () => {
    const { port, shadow, store, logger } = setup();
    port.nowMs = afterClose(200);
    const result = await shadow.runDue();
    expect(result).toMatchObject({ status: 'PROCESSED', processedDays: ['2024-07-19'] });
    const state = store.loadState()!;
    expect(state.firstDecisionDayMs).toBe(day(200));
    expect(state.lastProcessedDayMs).toBe(day(200));
    const names = logger.events.map((e) => e.message);
    expect(names).toEqual(
      expect.arrayContaining([
        'trend_ensemble_paper_started',
        'trend_ensemble_targets_computed',
        'trend_ensemble_rebalanced',
        'trend_ensemble_daily_summary',
      ]),
    );
    const [record] = store.loadDays();
    expect(record.equity).toBe(10_000);
    expect(record.execution.timeMs).toBe(day(201));
    expect(Object.values(record.execution.priceSources)).toEqual([
      'NEXT_DAY_KLINE_OPEN',
      'NEXT_DAY_KLINE_OPEN',
      'NEXT_DAY_KLINE_OPEN',
    ]);
    expect(record.execution.fills.length).toBeGreaterThan(0);
  });

  it('is idempotent per day: a second run the same day changes nothing', async () => {
    const { port, shadow, store } = setup();
    port.nowMs = afterClose(200);
    await shadow.runDue();
    const before = readFileSync(store.daysFile, 'utf8');
    port.nowMs += 3_600_000;
    expect((await shadow.runDue()).status).toBe('UP_TO_DATE');
    expect(readFileSync(store.daysFile, 'utf8')).toBe(before);
  });

  it('does not rebalance before the delay after the 00:00 UTC close', async () => {
    const { port, shadow, store } = setup();
    port.nowMs = afterClose(200);
    await shadow.runDue();
    port.nowMs = day(202) + DELAY - 1_000;
    expect((await shadow.runDue()).status).toBe('UP_TO_DATE');
    expect(store.loadState()!.lastProcessedDayMs).toBe(day(200));
  });

  it('catches up missed days in order after downtime and resumes after a restart', async () => {
    const first = setup();
    first.port.nowMs = afterClose(200);
    await first.shadow.runDue();
    // Process restarts 5 days later (new objects, same directory).
    const second = setup({ dir: first.dir, port: first.port });
    first.port.nowMs = afterClose(205);
    const result = await second.shadow.runDue();
    expect(result.processedDays).toEqual([
      '2024-07-20',
      '2024-07-21',
      '2024-07-22',
      '2024-07-23',
      '2024-07-24',
    ]);
    const days = second.store.loadDays();
    expect(days.map((d) => d.dayOpenMs)).toEqual([200, 201, 202, 203, 204, 205].map(day));
    // Catch-up days execute at the (final) next-day open; the latest at the live kline.
    expect(days[1].execution.priceSources.BTCUSDT).toBe('PANEL_OPEN');
    expect(days[5].execution.priceSources.BTCUSDT).toBe('NEXT_DAY_KLINE_OPEN');
    // Equity is chained: each day's return is relative to the previous close.
    for (let i = 1; i < days.length; i += 1)
      expect(days[i].dailyReturn).toBeCloseTo(days[i].equity / days[i - 1].equity - 1, 12);
  });

  it('ignores a journal record written after the last committed state (crash in between)', async () => {
    const { port, shadow, store } = setup();
    port.nowMs = afterClose(200);
    await shadow.runDue();
    const state = store.loadState()!;
    const [record] = store.loadDays();
    // Simulated crash: the day-201 record reached the journal, the state did not.
    store.commitDay({ ...record, dayOpenMs: day(201), day: '2024-07-20', equity: -1 }, state);
    expect(store.loadDays()).toHaveLength(1);
    port.nowMs = afterClose(201);
    await setup({ dir: store.dir, port }).shadow.runDue();
    const days = store.loadDays();
    expect(days).toHaveLength(2);
    expect(days[1].equity).toBeGreaterThan(0);
  });

  it('waits for late data, then follows the forward-fill rule after the grace period', async () => {
    const { port, shadow, store, logger } = setup();
    port.nowMs = afterClose(200);
    await shadow.runDue();
    port.laggingSymbols.add('ETHUSDT');
    port.nowMs = afterClose(201);
    const waiting = await shadow.runDue();
    expect(waiting.status).toBe('NOT_READY');
    expect(waiting.detail).toMatchObject({ bars: ['ETHUSDT'], nextOpen: ['ETHUSDT'] });
    expect(store.loadState()!.lastProcessedDayMs).toBe(day(200));
    // Still missing 6 h after the close: proceed, ETH forward-filled (research rule).
    port.nowMs = day(202) + 6 * 3_600_000 + 1;
    const result = await shadow.runDue();
    expect(result.status).toBe('PROCESSED');
    expect(logger.events.some((e) => e.message === 'trend_ensemble_data_fallback')).toBe(true);
    const last = store.loadDays().at(-1)!;
    expect(last.execution.priceSources.ETHUSDT).toBe('FORWARD_FILL');
  });

  it('disables itself when the persisted book does not match the config', async () => {
    const { port, shadow, dir } = setup();
    port.nowMs = afterClose(200);
    await shadow.runDue();
    const other = setup({ dir, port, equity: 5_000 });
    expect((await other.shadow.runDue()).status).toBe('DISABLED');
    expect(other.logger.events.find((e) => e.message === 'trend_ensemble_disabled')).toBeTruthy();
    expect(other.shadow.snapshot()).toMatchObject({
      disabledReason: 'STATE_INCOMPATIBLE_WITH_CONFIG',
    });
  });

  it('exposes the paper state in its snapshot', async () => {
    const { port, shadow } = setup();
    port.nowMs = afterClose(200);
    await shadow.runDue();
    const snapshot = shadow.snapshot();
    expect(snapshot).toMatchObject({
      strategy: 'TREND_ENSEMBLE',
      mode: 'shadow',
      candidateId: 'ens-1d-LS',
      definitionHash: 'f6ae7b1b09934df4',
      lastProcessedDay: '2024-07-19',
    });
    expect(Object.keys(snapshot.positions as object).length).toBeGreaterThan(0);
  });
});
