/**
 * Testnet forced entry (docs/TESTNET_VALIDATION.md).
 *
 * Micro-burst can go long periods without a single entry intent, so waiting for a
 * natural signal may never exercise the live order path. This builds ONE synthetic
 * entry request from the live market inputs and hands it to the REAL entry path
 * (`MicroEntryExecutor.open`: RiskEngine admission, PositionSizing, the final
 * market guard, OrderExecutionService, the durable entry/stop journals), lets the
 * PositionSupervisor manage the position, and after `holdMs` closes it through the
 * durable close coordinator. No execution logic lives here.
 *
 * The request must still pass every strategy-level entry guard (book freshness,
 * spread, depth, stop/target geometry, net room after costs): `forcedEntryGeometry`
 * picks a stop and a target that do, and refuses a `--stop-bps` the guard would reject.
 */
import type { Candle, Side } from '../shared/types';
import type { Logger } from '../observability/Logger';
import type { StateStore } from '../persistence/StateStore';
import type { DurableCloseCoordinator } from '../execution/DurableCloseCoordinator';
import type { PositionProtectionService } from '../positions/PositionProtectionService';
import type { MicroBurstLiveEntryRequest } from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import type {
  MicroBurstConfig,
  OrderBookSnapshot,
} from '../strategies/micro-burst/domain/MicroBurstTypes';
import type { MicroBurstInputFreshness } from '../strategies/micro-burst/domain/MicroBurstInputFreshness';
import { MICRO_RISK_SIZED_POSITION_FRACTION } from '../strategies/micro-burst/domain/MicroBurstContextualRiskPolicy';
import { createMicroBurstEpisodeId } from '../strategies/micro-burst/domain/MicroBurstIdentity';

/** Slack kept from each guard bound so a few bps of price drift before the send do not flip it. */
export const FORCED_ENTRY_SAFETY_BPS = 5;

export interface ForcedEntryOptions {
  symbol: string;
  side: Side;
  stopBps: number;
  targetBps?: number;
  holdMs: number;
  /** How long to wait for fresh book/flow/BTC/candle inputs after startup. */
  readyTimeoutMs?: number;
  /** How long to wait for the position to be flat after the hold-time close. */
  closeTimeoutMs?: number;
  pollMs?: number;
}

export interface ForcedEntryGeometry {
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  stopBps: number;
  targetBps: number;
  minStopBps: number;
  maxStopBps: number;
  minTargetBps: number;
  targetRaised: boolean;
}

type GuardConfig = Pick<
  MicroBurstConfig,
  | 'structuralInvalidationBufferBps'
  | 'nearLevelThresholdBps'
  | 'minRoomBps'
  | 'minRewardRisk'
  | 'exitEstimatedRoundTripCostBps'
>;

/** Bounds of the stop distance the micro-burst entry guard accepts (MicroBurstEntryMarketGuard). */
export function forcedStopBounds(config: GuardConfig): { min: number; max: number } {
  return {
    min: config.structuralInvalidationBufferBps + FORCED_ENTRY_SAFETY_BPS,
    max:
      config.structuralInvalidationBufferBps +
      config.nearLevelThresholdBps -
      FORCED_ENTRY_SAFETY_BPS,
  };
}

/**
 * Smallest target distance with enough gross and net room (after the estimated
 * round-trip costs) for `stopBps`, robust to `FORCED_ENTRY_SAFETY_BPS` of adverse price
 * move between the geometry and the guard: such a move shortens the room AND lengthens
 * the risk, so the net reward/risk condition needs `(1 + minRewardRisk) × slack`, not
 * just `slack` (testnet 2026-12, F10: 85 bps for a 30 bps stop gave
 * MICRO_EXECUTABLE_NET_ROOM_LOST).
 */
export function forcedMinTargetBps(stopBps: number, config: GuardConfig): number {
  const cost = config.exitEstimatedRoundTripCostBps;
  const slack = FORCED_ENTRY_SAFETY_BPS;
  const risk = stopBps + slack;
  return Math.ceil(
    Math.max(
      config.minRoomBps,
      config.minRewardRisk * risk,
      config.minRoomBps + cost,
      config.minRewardRisk * (risk + cost) + cost,
    ) + slack,
  );
}

/**
 * Stop/target prices for a forced entry at the current top of book. Throws with an
 * operator-readable message when the stop distance is outside the guard's range.
 */
export function forcedEntryGeometry(
  side: Side,
  book: Pick<OrderBookSnapshot, 'bidDepth' | 'askDepth'>,
  stopBps: number,
  requestedTargetBps: number | undefined,
  config: GuardConfig,
): ForcedEntryGeometry {
  const bounds = forcedStopBounds(config);
  if (!Number.isFinite(stopBps) || stopBps < bounds.min || stopBps > bounds.max)
    throw new Error(
      `--stop-bps ${stopBps} is outside [${bounds.min}, ${bounds.max}]: the micro-burst entry ` +
        `guard needs the stop beyond the ${config.structuralInvalidationBufferBps} bps invalidation ` +
        `buffer and within ${config.nearLevelThresholdBps} bps of it`,
    );
  const entryPrice = side === 'LONG' ? book.askDepth[0]?.price : book.bidDepth[0]?.price;
  if (!Number.isFinite(entryPrice) || !(entryPrice > 0)) throw new Error('BOOK_TOP_UNAVAILABLE');
  const minTargetBps = forcedMinTargetBps(stopBps, config);
  const targetBps = Math.max(requestedTargetBps ?? 0, minTargetBps);
  const sign = side === 'LONG' ? 1 : -1;
  return {
    entryPrice,
    stopPrice: entryPrice * (1 - (sign * stopBps) / 10_000),
    targetPrice: entryPrice * (1 + (sign * targetBps) / 10_000),
    stopBps,
    targetBps,
    minStopBps: bounds.min,
    maxStopBps: bounds.max,
    minTargetBps,
    targetRaised: requestedTargetBps !== undefined && requestedTargetBps < minTargetBps,
  };
}

/** The pieces of the composed trading runtime the forced entry drives (all real objects). */
export interface ForcedEntryRuntime {
  exchange: {
    getServerTime(): Promise<number>;
    getCandles(symbol: string, interval: string, limit: number): Promise<Candle[]>;
  };
  strategyRuntime: {
    readMicroBurstInputWatermarks(symbol: string):
      | {
          book: OrderBookSnapshot | undefined;
          flowEventAtMs: number | undefined;
          btcEventAtMs: number | undefined;
        }
      | undefined;
  };
  entries: { open(request: MicroBurstLiveEntryRequest): Promise<boolean> };
  states: { forSymbol(symbol: string): StateStore };
  locks: {
    tryAcquire(key: string): (() => void) | null;
    /** Waits for the key; waiters are woken first when the holder releases it. */
    acquire(key: string): Promise<() => void>;
  };
  closeCoordinator: Pick<DurableCloseCoordinator, 'closeManaged'>;
  protection: PositionProtectionService;
  loop: { requestSupervision(symbol: string): boolean };
  logger: Logger;
}

export type ForcedEntryStatus =
  | 'INPUTS_NOT_READY'
  | 'NOT_OPENED'
  | 'CLOSED_BEFORE_HOLD'
  | 'CLOSED_AFTER_HOLD'
  | 'CLOSE_PENDING'
  | 'LEFT_OPEN'
  | 'ABORTED';

export interface ForcedEntryOutcome {
  status: ForcedEntryStatus;
  detail: string;
  geometry?: ForcedEntryGeometry;
  tradeId?: string;
}

export interface ForcedEntryClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** True once the operator asked to stop (SIGINT/SIGTERM). */
  aborted?(): boolean;
}

interface ReadyInputs {
  book: OrderBookSnapshot;
  freshness: MicroBurstInputFreshness;
}

/** Waits until every input the entry guard checks is present and fresh. */
async function waitForInputs(
  runtime: ForcedEntryRuntime,
  options: ForcedEntryOptions,
  config: MicroBurstConfig,
  clock: ForcedEntryClock,
): Promise<ReadyInputs | string> {
  const deadline = clock.now() + (options.readyTimeoutMs ?? 120_000);
  let missing = 'NOT_CHECKED';
  while (clock.now() <= deadline && !clock.aborted?.()) {
    const inputs = runtime.strategyRuntime.readMicroBurstInputWatermarks(options.symbol);
    const localNow = clock.now();
    const book = inputs?.book;
    if (
      !book ||
      book.status !== 'HEALTHY' ||
      localNow - book.observedAtMs > config.bookFreshnessMaxMs / 3
    )
      missing = 'ORDER_BOOK_NOT_HEALTHY';
    else if (inputs?.flowEventAtMs === undefined) missing = 'AGG_TRADE_FLOW_MISSING';
    else if (inputs.btcEventAtMs === undefined) missing = 'BTC_CONTEXT_MISSING';
    else {
      const exchangeNow = await runtime.exchange.getServerTime();
      const candles = await runtime.exchange.getCandles(options.symbol, '1m', 3);
      const closed = candles
        .map((candle) => candle.closeTime)
        .filter((closeTime) => Number.isFinite(closeTime) && closeTime <= exchangeNow);
      const candleCloseTimeMs = closed.length ? Math.max(...closed) : undefined;
      if (
        candleCloseTimeMs === undefined ||
        exchangeNow - candleCloseTimeMs > config.candleFreshness1mMaxMs
      )
        missing = 'CLOSED_1M_CANDLE_STALE';
      else if (
        inputs.flowEventAtMs > exchangeNow ||
        exchangeNow - inputs.flowEventAtMs > config.bookFreshnessMaxMs
      )
        missing = 'AGG_TRADE_FLOW_STALE';
      else if (
        inputs.btcEventAtMs > exchangeNow ||
        exchangeNow - inputs.btcEventAtMs > config.btcFreshnessMaxMs
      )
        missing = 'BTC_CONTEXT_STALE';
      else
        return {
          book,
          freshness: {
            schemaVersion: 1,
            signalAsOfMs: exchangeNow,
            localDecisionAtMs: clock.now(),
            exchangeDecisionAtMs: exchangeNow,
            candleCloseTimeMs,
            btcEventAtMs: inputs.btcEventAtMs,
            flowEventAtMs: inputs.flowEventAtMs,
            bookReceivedAtMs: book.observedAtMs,
          },
        };
    }
    await clock.sleep(options.pollMs ?? 1_000);
  }
  return clock.aborted?.() ? 'ABORTED' : missing;
}

function isOpen(store: StateStore): boolean {
  return store.get().mode !== 'IDLE';
}

/**
 * Runs one forced entry on an already started runtime and returns when the
 * position is flat again (or the close is still pending after `closeTimeoutMs`).
 */
export async function runForcedEntry(
  runtime: ForcedEntryRuntime,
  options: ForcedEntryOptions,
  config: MicroBurstConfig,
  clock: ForcedEntryClock,
): Promise<ForcedEntryOutcome> {
  const { logger } = runtime;
  const { symbol } = options;
  const store = runtime.states.forSymbol(symbol);
  if (isOpen(store))
    return {
      status: 'NOT_OPENED',
      detail: `${symbol} already has a bot position (mode ${store.get().mode})`,
    };

  const inputs = await waitForInputs(runtime, options, config, clock);
  if (typeof inputs === 'string')
    return {
      status: inputs === 'ABORTED' ? 'ABORTED' : 'INPUTS_NOT_READY',
      detail: `market inputs not ready for ${symbol}: ${inputs}`,
    };
  const geometry = forcedEntryGeometry(
    options.side,
    inputs.book,
    options.stopBps,
    options.targetBps,
    config,
  );
  const requestedAt = clock.now();
  const signalId = `TESTNET_FORCED_${symbol}_${options.side}_${requestedAt}`;
  const request: MicroBurstLiveEntryRequest = {
    symbol,
    side: options.side,
    signalId,
    strategyVersion: 'MICRO',
    requestedAt,
    leverage: 1,
    positionFraction: MICRO_RISK_SIZED_POSITION_FRACTION,
    structuralStopPrice: geometry.stopPrice,
    destinationPrice: geometry.targetPrice,
    diagnostics: {
      decisionId: signalId,
      // The durable entry journal only accepts canonical micro episode ids (F2).
      episodeId: createMicroBurstEpisodeId(symbol, options.side, requestedAt, 'TESTNET_FORCED'),
      signalSnapshotAtMs: inputs.freshness.signalAsOfMs,
      inputFreshness: inputs.freshness,
      testnetForcedEntry: true,
      riskToInvalidationBps: geometry.stopBps,
      roomToTargetBps: geometry.targetBps,
    },
  };
  logger.warn('testnet_force_entry_submitted', {
    symbol,
    side: options.side,
    signalId,
    referencePrice: geometry.entryPrice,
    stopPrice: geometry.stopPrice,
    targetPrice: geometry.targetPrice,
    stopBps: geometry.stopBps,
    targetBps: geometry.targetBps,
    targetRaised: geometry.targetRaised,
    holdMs: options.holdMs,
  });

  const opened = await runtime.entries.open(request);
  if (!opened) {
    const pending = isOpen(store);
    logger.warn('testnet_force_entry_result', { symbol, signalId, opened, positionOpen: pending });
    if (!pending)
      return {
        status: 'NOT_OPENED',
        detail:
          'the entry path refused or failed (see micro_burst_live_entry_denied / ' +
          '_not_opened / _unprotected_* in the log)',
        geometry,
      };
    // Protection failed and the position is being closed by the real path: wait for flat.
    return waitFlat(runtime, store, options, clock, geometry, 'CLOSED_BEFORE_HOLD');
  }
  const tradeId = store.get().lastTradeId;
  logger.warn('testnet_force_entry_result', { symbol, signalId, opened, tradeId });

  const holdUntil = clock.now() + options.holdMs;
  while (clock.now() < holdUntil && isOpen(store) && !clock.aborted?.())
    await clock.sleep(Math.min(options.pollMs ?? 1_000, Math.max(0, holdUntil - clock.now())));
  if (!isOpen(store)) {
    logger.warn('testnet_force_entry_closed_before_hold', { symbol, tradeId });
    return {
      status: 'CLOSED_BEFORE_HOLD',
      detail: 'closed by the stop or the exit policy before the hold time',
      geometry,
      tradeId,
    };
  }
  if (clock.aborted?.()) {
    // Operator stop during the hold (restart-recovery session): keep the protected
    // position open on the exchange for the next process to recover.
    logger.warn('testnet_force_entry_left_open', { symbol, tradeId });
    return {
      status: 'LEFT_OPEN',
      detail:
        'interrupted during the hold: the position stays open with its stop for the next start',
      geometry,
      tradeId,
    };
  }

  // Hold elapsed: close through the durable close coordinator under the symbol lock.
  logger.warn('testnet_force_entry_hold_close', { symbol, tradeId, holdMs: options.holdMs });
  const closeDeadline = clock.now() + (options.closeTimeoutMs ?? 60_000);
  while (isOpen(store) && clock.now() <= closeDeadline) {
    const release = await lockWithin(runtime, symbol, closeDeadline, options, clock);
    if (release) {
      try {
        await runtime.closeCoordinator.closeManaged(symbol, store, runtime.protection);
      } catch (error) {
        logger.error('testnet_force_entry_close_failed', { symbol, error: String(error) });
      } finally {
        release();
      }
      // Supervision observes the flat position and records the exit (history, ledger).
      runtime.loop.requestSupervision(symbol);
    }
    if (isOpen(store)) await clock.sleep(options.pollMs ?? 1_000);
  }
  return isOpen(store)
    ? {
        status: 'CLOSE_PENDING',
        detail: 'still open after the close timeout: supervision keeps retrying (check the log)',
        geometry,
        tradeId,
      }
    : { status: 'CLOSED_AFTER_HOLD', detail: 'closed after the hold time', geometry, tradeId };
}

/**
 * Waits in the symbol lock's queue until `deadline` (testnet N3). Polling `tryAcquire`
 * every `pollMs` lost the race against a supervision cycle that held the lock most of
 * the time and re-took it on its next tick: the hold close went out 14 s late (the exit
 * policy closed first). A queued waiter is woken as soon as the holder releases it.
 * A lock granted after the deadline is released at once.
 */
async function lockWithin(
  runtime: ForcedEntryRuntime,
  symbol: string,
  deadline: number,
  options: ForcedEntryOptions,
  clock: ForcedEntryClock,
): Promise<(() => void) | undefined> {
  const pending = runtime.locks.acquire(symbol);
  let release: (() => void) | undefined;
  while (!release && clock.now() <= deadline) {
    release = await Promise.race([
      pending,
      clock.sleep(options.pollMs ?? 1_000).then(() => undefined),
    ]);
  }
  if (!release) void pending.then((late) => late()).catch(() => undefined);
  return release;
}

async function waitFlat(
  runtime: ForcedEntryRuntime,
  store: StateStore,
  options: ForcedEntryOptions,
  clock: ForcedEntryClock,
  geometry: ForcedEntryGeometry,
  status: ForcedEntryStatus,
): Promise<ForcedEntryOutcome> {
  const deadline = clock.now() + (options.closeTimeoutMs ?? 60_000);
  while (isOpen(store) && clock.now() <= deadline) {
    runtime.loop.requestSupervision(options.symbol);
    await clock.sleep(options.pollMs ?? 1_000);
  }
  return isOpen(store)
    ? {
        status: 'CLOSE_PENDING',
        detail: 'protection failed and the position is still open: supervision keeps retrying',
        geometry,
      }
    : { status, detail: 'protection failed; the entry path closed the position', geometry };
}
