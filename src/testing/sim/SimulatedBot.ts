/**
 * End-to-end harness: the real composition root (`composeStrategyRuntime`) wired to the
 * in-memory `FakeBinanceExchange`, a temp `runtime.data_dir`/`logging.dir` and a
 * capturing logger. Test-only.
 *
 * What is real: TradingSettings from a validated config, durable entry/stop/close
 * journals, the net-loss ledger (SQLite), symbol state files, MicroEntryExecutor,
 * RiskEngine, OrderExecutionService, PositionSupervisor + protection, close accounting,
 * trade history and settlement into the ledger, BotRuntime startup reconciliation.
 *
 * What is simulated: the exchange (see FakeBinanceExchange) and the market-data plane.
 * The strategy runtime's websocket producers are not started; its book/exit/liquidity
 * snapshots are answered from the simulator's mark price. Entries are submitted as the
 * strategy would (`MicroBurstLiveEntryRequest`) through `open()`.
 *
 * Time: callers are expected to install fake timers (`useSimClock`) so that watchers,
 * max-hold and cooldowns advance deterministically; `settle()` drives a promise while
 * advancing the fake clock in small steps and yielding to real I/O.
 */
import { TelegramChannels } from '../../notifications/TelegramChannels';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as realSetImmediate, setTimeout as realSetTimeout } from 'node:timers';
import { vi } from 'vitest';
import { composeStrategyRuntime } from '../../bootstrap/StrategyComposition';
import type { ApplicationInfrastructure } from '../../bootstrap/ApplicationInfrastructure';
import { TradingSettings } from '../../config/TradingSettings';
import { FsStateStore } from '../../persistence/FsStateStore';
import type { Logger } from '../../observability/Logger';
import type { StrategyExecutionIntent } from '../../strategies/StrategyExecution';
import { validateMicroBurstEntryMarket } from '../../strategies/micro-burst/domain/MicroBurstEntryMarketGuard';
import type { MicroBurstLiveEntryRequest } from '../../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import type { BotState } from '../../shared/types';
import { testConfig, testSecrets, type TestConfigOverrides } from '../testConfig';
import { type FakeBinanceExchange } from './FakeBinanceExchange';

export const SIM_SYMBOL = 'ETHUSDT';
/** 2026-12-17T10:00:00Z: a fixed UTC day for daily-loss accounting. */
export const SIM_START_MS = Date.UTC(2026, 11, 17, 10, 0, 0);

export interface LogRecord {
  level: 'debug' | 'info' | 'warn' | 'error';
  /** Simulated time of the record. */
  atMs: number;
  message: string;
  context?: Record<string, unknown>;
}

/** Fake setTimeout/setInterval/Date; setImmediate/nextTick stay real for file I/O. */
export function useSimClock(now = SIM_START_MS): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    now,
  });
  // Monotonic readers (e.g. the ledger's UTC clock via perf_hooks) follow the fake clock.
  const origin = performance.now() - now;
  vi.spyOn(performance, 'now').mockImplementation(() => origin + Date.now());
}

const yieldToIo = () => new Promise<void>((resolve) => realSetImmediate(resolve));
/** A real (unfaked) 1 ms timer: lets in-flight file I/O callbacks run before time moves. */
const pauseForIo = () => new Promise<void>((resolve) => realSetTimeout(resolve, 1));

/**
 * Real asynchronous work still in flight: libuv file-system requests (fs callbacks,
 * fs.promises, FileHandle closes).
 */
const IO_RESOURCE = /^(FSReq|CloseReq|FileHandle.*Req)/;
function pendingIo(): number {
  return process.getActiveResourcesInfo().filter((name) => IO_RESOURCE.test(name)).length;
}

/** Wall-clock cap on waiting for real I/O, so a stuck request fails loudly instead of hanging. */
const IO_QUIESCENCE_LIMIT_MS = 20_000;

/**
 * Waits (in real time) until no real I/O is in flight. Simulated time must only move
 * while the system is blocked on timers: if it also moved while a state file or journal
 * write was pending, how much simulated time an operation "takes" would depend on host
 * disk/CPU speed, and timing-sensitive paths (unprotected-position deadline, exit
 * observations that must advance, cooldowns) would diverge under load.
 */
async function waitForIoQuiescence(): Promise<void> {
  const startedAt = process.hrtime.bigint();
  for (;;) {
    for (let i = 0; i < 10; i += 1) await yieldToIo();
    if (pendingIo() === 0) return;
    if (Number(process.hrtime.bigint() - startedAt) / 1e6 > IO_QUIESCENCE_LIMIT_MS)
      throw new Error(
        `SIM_IO_NOT_QUIESCENT after ${IO_QUIESCENCE_LIMIT_MS} ms real time: ${process.getActiveResourcesInfo().join(',')}`,
      );
    await pauseForIo();
  }
}

/**
 * Exactly one helper drives the fake clock at a time. `settle(bot.reconcile())` would
 * otherwise run two drivers at once (the outer settle's 25 ms steps interleaved with the
 * inner elapse/settle), and how far time moved would depend on real scheduling.
 */
let clockDriven = false;

/**
 * Resolves `work` while advancing the fake clock `stepMs` at a time. Time only moves once
 * pending real I/O has completed, so the simulated duration of an operation is independent
 * of host load. Fails if it does not settle within `maxMs` of simulated time. When `work`
 * already drives the clock itself (e.g. `bot.reconcile()`), settle just awaits it.
 */
export async function settle<T>(
  work: Promise<T> | (() => Promise<T>),
  options: { stepMs?: number; maxMs?: number } = {},
): Promise<T> {
  const promise = typeof work === 'function' ? work() : work;
  if (clockDriven) return promise;
  clockDriven = true;
  try {
    let done = false;
    let value: T | undefined;
    let failure: unknown;
    let failed = false;
    promise.then(
      (result) => {
        done = true;
        value = result;
      },
      (error: unknown) => {
        done = true;
        failed = true;
        failure = error;
      },
    );
    const step = options.stepMs ?? 25;
    const maxMs = options.maxMs ?? 60_000;
    let elapsed = 0;
    while (!done) {
      await waitForIoQuiescence();
      if (done) break;
      if (elapsed >= maxMs) throw new Error(`SIM_SETTLE_TIMEOUT after ${maxMs} ms simulated`);
      await vi.advanceTimersByTimeAsync(step);
      elapsed += step;
    }
    if (failed) throw failure;
    return value as T;
  } finally {
    clockDriven = false;
  }
}

/** Advances simulated time while letting pending I/O complete. */
export function elapse(ms: number, stepMs = 250): Promise<void> {
  if (clockDriven)
    return Promise.reject(
      new Error('SIM_CLOCK_ALREADY_DRIVEN: elapse() inside a running settle()'),
    );
  clockDriven = true;
  return (async () => {
    for (let done = 0; done < ms; done += stepMs) {
      await waitForIoQuiescence();
      await vi.advanceTimersByTimeAsync(Math.min(stepMs, ms - done));
    }
    await waitForIoQuiescence();
  })().finally(() => {
    clockDriven = false;
  });
}

export interface SimulatedBotOptions {
  exchange: FakeBinanceExchange;
  /** Reuse a data directory to simulate a restart. */
  dir?: string;
  config?: TestConfigOverrides;
}

export type SimulatedBot = Awaited<ReturnType<typeof startSimulatedBot>>;

/** Builds the production composition against the simulator and runs startup (no loop). */
export async function startSimulatedBot(options: SimulatedBotOptions) {
  const { exchange } = options;
  const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sim-bot-'));
  const dataDir = path.join(dir, 'data');
  const logsDir = path.join(dir, 'logs');
  const config = testConfig(
    deepMerge(
      {
        bot: { mode: 'live', environment: 'testnet' },
        universe: { symbols: [SIM_SYMBOL] },
        runtime: { data_dir: dataDir },
        logging: { dir: logsDir, to_file: false },
        telegram: { enabled: false },
        risk: { min_cooldown_ms: 0, max_leverage: 20 },
      },
      options.config ?? {},
    ),
  );
  const logs: LogRecord[] = [];
  const record =
    (level: LogRecord['level']) =>
    (message: string, context?: Record<string, unknown>): void => {
      logs.push({ level, atMs: Date.now(), message, context });
    };
  const logger: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
  const alerts: string[] = [];
  const settings = new TradingSettings(config, {
    codeCommitSha: 'b'.repeat(40),
    configHash: 'a'.repeat(64),
  });
  const stateStore = FsStateStore.forDataDir(dataDir);
  const infrastructure = {
    ctx: {
      config,
      loaded: { path: path.join(dir, 'bot.yaml'), hash: 'a'.repeat(64) },
      secrets: testSecrets({ BINANCE_API_KEY: 'sim-key', BINANCE_API_SECRET: 'sim-secret' }),
      build: { commit: 'b'.repeat(40) },
      paths: { dataDir, logsDir },
    },
    logger,
    telegram: null,
    telegramChannels: TelegramChannels.disabled(),
    exchange: Object.assign(exchange, {
      getServerTimeWithSignal: async () => exchange.getServerTime(),
    }),
    stateStore,
    notifier: {
      sendMessage: async (message: string) => {
        alerts.push(message);
      },
      sendAlert: async (title: string, body: string) => {
        alerts.push(`${title}\n${body}`);
      },
      send: async (_channel: string, message: string) => {
        alerts.push(message);
      },
    },
    settings,
  } as unknown as ApplicationInfrastructure;
  const composed = composeStrategyRuntime(infrastructure);
  const { trading } = composed;
  const market = trading.strategyRuntime;
  // The market-data plane is simulated: no websocket producers, snapshots from the mark.
  vi.spyOn(market, 'start').mockResolvedValue(undefined);
  vi.spyOn(market, 'stop').mockResolvedValue(undefined);
  vi.spyOn(market, 'readMicroBurstExecutionBook').mockImplementation(
    (symbol) => exchange.book(symbol) as ReturnType<typeof market.readMicroBurstExecutionBook>,
  );
  vi.spyOn(market, 'validateMicroBurstEntryMarket').mockImplementation(
    (intent: StrategyExecutionIntent, quantity: number) =>
      validateMicroBurstEntryMarket(
        intent,
        quantity,
        exchange.book(intent.symbol),
        Date.now(),
        (intent.metadata.contextualPolicy as { config: never }).config,
      ),
  );
  vi.spyOn(market, 'readMicroBurstExitMarket').mockImplementation((symbol) => ({
    currentPrice: exchange.mark(symbol),
    observedAtMs: Date.now(),
    volatilityBps: 1,
    currentBookPressure: null,
    currentBtcContext: null,
    marketEvidence: null,
  }));
  vi.spyOn(market, 'readLiquidityStatus').mockImplementation(() => ({
    status: 'FRESH',
    stress: 0,
    inputVersion: 'DEPTH20_PARTIAL_V1',
    receiveAgeMs: 0,
  }));
  await settle(trading.runtime.start(false));

  let episode = 0;
  const state = (): BotState => trading.states.forSymbol(SIM_SYMBOL).get();
  const bot = {
    dir,
    dataDir,
    logsDir,
    exchange,
    trading,
    composed,
    logs,
    alerts,
    state,
    /** Log records with this message. */
    logged: (message: string) => logs.filter((entry) => entry.message === message),
    /** Submits a live entry exactly as the strategy runtime does. */
    open: (overrides: Partial<MicroBurstLiveEntryRequest> = {}) => {
      episode += 1;
      const now = Date.now();
      const side = overrides.side ?? 'LONG';
      const mark = exchange.mark(overrides.symbol ?? SIM_SYMBOL);
      const request: MicroBurstLiveEntryRequest = {
        symbol: SIM_SYMBOL,
        side,
        signalId: `sim-signal-${now}-${episode}`,
        strategyVersion: 'MICRO',
        requestedAt: now,
        leverage: 10,
        positionFraction: 0.9,
        structuralStopPrice: Number((side === 'LONG' ? mark * 0.995 : mark * 1.005).toFixed(2)),
        destinationPrice: Number((side === 'LONG' ? mark * 1.015 : mark * 0.985).toFixed(2)),
        diagnostics: {
          episodeId: `MB-EP-${(now.toString(16) + episode.toString(16)).padStart(24, '0').slice(-24)}`,
          signalSnapshotAtMs: now,
        },
        ...overrides,
      };
      return trading.entries.open(request);
    },
    /** One supervision pass for the symbol (same lock as the supervision loop). */
    supervise: async (symbol = SIM_SYMBOL) => {
      // Waits for any supervision the user-data stream already launched on this symbol.
      // Woken by the holder's release (not by polling), so the simulated time at which
      // this pass runs does not depend on real scheduling; the enclosing settle() drives
      // the clock meanwhile.
      const release = await trading.locks.acquire(symbol);
      try {
        await trading.supervisor.supervise(symbol);
        return true;
      } finally {
        release();
      }
    },
    /**
     * One production watchdog period (10 s): entry/close/stop reconciliation and
     * settlement into the net-loss ledger run as they do live, then settlement once more
     * so evidence published by the stop retirement in this period is consumed.
     */
    reconcile: async () => {
      await elapse(10_000);
      await settle(trading.settlement.reconcile());
    },
    /** Graceful shutdown: drains tasks, flushes state, closes journals and ledger. */
    stop: () => trading.runtime.stop(),
    /**
     * Abrupt process death: nothing is flushed or closed. Periodic work of this
     * incarnation is cancelled and its journal writer locks are released, as the OS
     * would on exit, so a new incarnation can take over the same data directory.
     */
    crash: () => {
      clearInterval((trading.runtime as unknown as { watchdog?: NodeJS.Timeout }).watchdog);
      composed.microNetLossLedger?.close();
      for (const file of listFiles(dataDir)) if (file.endsWith('.lock')) fs.rmSync(file);
    },
  };
  return bot;
}

function deepMerge(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = out[key];
    out[key] =
      value && typeof value === 'object' && !Array.isArray(value) && current
        ? deepMerge(current as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return out;
}

function listFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(root, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}
