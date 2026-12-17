/**
 * Wires the trend-ensemble (frozen `ens-1d-LS`): public market-data source with its disk
 * cache, paper store, shadow executor and the daily scheduler; in `live` mode (TESTNET only)
 * also the real-order executor, which runs right after the paper book in the same job and
 * keeps the paper book as its parity reference, plus a periodic risk monitor.
 * Returns undefined when the strategy is off (`strategies.trend_ensemble.mode` or the
 * `bot.mode` ceiling). Paths: `<runtime.data_dir>/trend-ensemble/` (live: `.../live/`).
 */
import path from 'node:path';
import type { HistoricalMarketDataPort } from '../market-data/MarketData';
import type { Logger } from '../observability/Logger';
import type { TrendEnsembleSettings } from '../config/views';
import { TREND_LIVE_MAINNET_REFUSAL } from '../config/schema';
import { isPortfolioTradingPort } from '../exchange/Exchange';
import {
  DailyPortfolioScheduler,
  type PortfolioStrategyRuntime,
} from '../runtime/DailyPortfolioScheduler';
import {
  ENS_1D_LS,
  HISTORY_ANCHOR_DAY,
} from '../strategies/trend-ensemble/domain/TrendEnsembleDefinition';
import { TrendEnsembleStrategy } from '../strategies/trend-ensemble/domain/TrendEnsembleStrategy';
import { dailyVolatility } from '../strategies/trend-ensemble/domain/TrendPortfolioRisk';
import { TrendEnsembleShadow } from '../strategies/trend-ensemble/application/TrendEnsembleShadow';
import { TrendLiveExecutor } from '../strategies/trend-ensemble/application/TrendLiveExecutor';
import {
  TrendLiveStore,
  trendLiveDir,
} from '../strategies/trend-ensemble/application/TrendLiveStore';
import { TrendMarketDataSource } from '../strategies/trend-ensemble/application/TrendMarketDataSource';
import { TrendPaperStore } from '../strategies/trend-ensemble/application/TrendPaperStore';

export function trendEnsembleDir(dataDir: string): string {
  return path.join(dataDir, 'trend-ensemble');
}

export function isHistoricalMarketDataPort(value: unknown): value is HistoricalMarketDataPort {
  const port = value as Partial<HistoricalMarketDataPort> | null;
  return (
    typeof port?.getServerTime === 'function' &&
    typeof port.getKlinesRange === 'function' &&
    typeof port.getFundingRateHistory === 'function'
  );
}

const RETRY_STATUSES: ReadonlySet<string> = new Set(['NOT_READY', 'ERROR']);

/**
 * Scheduler status of one trend job run (paper book, then the live executor when present).
 * Retry soon when either side is waiting for data or an ambiguous order; `BUSY` stays
 * distinct (short bounded retry in the scheduler), never folded into `UP_TO_DATE` (T-1).
 */
export function combineTrendRunStatus(paper: string, live: string | undefined): string {
  if (RETRY_STATUSES.has(paper)) return paper;
  if (live !== undefined && RETRY_STATUSES.has(live)) return live;
  if (paper === 'BUSY' || live === 'BUSY') return 'BUSY';
  if (live === 'PROCESSED') return 'PROCESSED';
  return paper;
}

/** Volatility lookback of the frozen sizing (60 daily returns), reused for emergency stops. */
const EMERGENCY_STOP_VOL_LOOKBACK = ENS_1D_LS.sizing.volLookbackBars;

export function composeTrendEnsembleShadow(input: {
  settings: TrendEnsembleSettings;
  exchange: unknown;
  dataDir: string;
  logger: Logger;
  notify?: (text: string) => Promise<void>;
  /** Alerts channel for live risk events; falls back to `notify` when absent. */
  alert?: (text: string) => Promise<void>;
  /** Timer seam of the live monitor (tests). */
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}): PortfolioStrategyRuntime | undefined {
  const { settings, logger } = input;
  if (settings.mode === 'off') return undefined;
  if (!isHistoricalMarketDataPort(input.exchange))
    throw new Error(
      'TREND_ENSEMBLE_EXCHANGE_PORT_MISSING: historical klines/funding not supported',
    );
  const live = settings.mode === 'live';
  // Third gate (schema and settings view are the first two): never real orders off testnet.
  if (live && settings.environment !== 'testnet') throw new Error(TREND_LIVE_MAINNET_REFUSAL);
  if (live && !isPortfolioTradingPort(input.exchange))
    throw new Error('TREND_ENSEMBLE_LIVE_PORT_MISSING: portfolio trading not supported');
  const port = input.exchange;
  const dir = trendEnsembleDir(input.dataDir);
  const strategy = new TrendEnsembleStrategy(ENS_1D_LS);
  const source = new TrendMarketDataSource({
    port,
    dir: path.join(dir, 'market'),
    symbols: settings.symbols,
    anchorMs: Date.parse(`${HISTORY_ANCHOR_DAY}T00:00:00Z`),
    logger,
  });
  const paperStore = new TrendPaperStore(dir);
  const shadow = new TrendEnsembleShadow({
    strategy,
    source,
    store: paperStore,
    clock: port,
    symbols: settings.symbols,
    paperEquityUsdt: settings.paperEquityUsdt,
    rebalanceDelayMs: settings.rebalanceDelayMs,
    logger,
    notify: input.notify,
  });
  const executor =
    live && isPortfolioTradingPort(port)
      ? new TrendLiveExecutor({
          port,
          store: new TrendLiveStore(trendLiveDir(dir)),
          latestPaperDay: () => paperStore.loadDays().at(-1),
          symbols: settings.symbols,
          environment: settings.environment,
          settings: settings.live,
          rebalanceBand: ENS_1D_LS.sizing.rebalanceBand,
          maxGrossLeverage: ENS_1D_LS.sizing.maxGrossLeverage,
          dailyVol: (symbol) =>
            dailyVolatility(
              source.dailyBars(symbol).map((bar) => bar.close),
              EMERGENCY_STOP_VOL_LOOKBACK,
            ),
          logger,
          notify: input.notify,
          alert: input.alert,
        })
      : undefined;
  const scheduler = new DailyPortfolioScheduler({
    job: {
      name: 'trend_ensemble',
      runDue: async () => {
        const paper = await shadow.runDue();
        if (!executor)
          return {
            status: combineTrendRunStatus(paper.status, undefined),
            processedDays: paper.processedDays,
          };
        const result = await executor.runCycle();
        return {
          status: combineTrendRunStatus(paper.status, result.status),
          processedDays: paper.processedDays,
        };
      },
      cancel: () => shadow.cancel(),
    },
    delayMs: settings.rebalanceDelayMs,
    ...(live && settings.live.testRebalanceEveryMs > 0
      ? { periodMs: settings.live.testRebalanceEveryMs }
      : {}),
    logger,
  });
  const setTimer =
    input.setInterval ??
    ((callback: () => void, ms: number) => {
      const handle = setInterval(callback, ms);
      handle.unref?.();
      return handle;
    });
  const clearTimer =
    input.clearInterval ?? ((handle: unknown) => clearInterval(handle as NodeJS.Timeout));
  let monitor: unknown;
  let monitorRun: Promise<unknown> | undefined;
  return {
    name: 'trend_ensemble',
    mode: live ? 'live' : 'shadow',
    start: () => {
      scheduler.start();
      if (executor && monitor === undefined)
        monitor = setTimer(() => {
          if (monitorRun) return;
          monitorRun = executor.monitor().finally(() => {
            monitorRun = undefined;
          });
        }, settings.live.monitorIntervalMs);
    },
    stop: async () => {
      if (monitor !== undefined) clearTimer(monitor);
      monitor = undefined;
      await scheduler.stop();
      await monitorRun;
    },
    snapshot: () => ({
      ...shadow.snapshot(),
      scheduler: scheduler.health(),
      ...(executor ? { mode: 'live', live: executor.snapshot() } : {}),
    }),
  };
}
