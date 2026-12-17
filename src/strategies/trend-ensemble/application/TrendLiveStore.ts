/**
 * Durable state of the trend-ensemble LIVE book, in `<data_dir>/trend-ensemble/live/`
 * (next to the paper book, written with the same fsync helpers):
 *
 * - `state.json`    — baseline/peak equity, last executed cycle, symbols already set up
 *                     (leverage + margin), known emergency stops. Replaced atomically.
 * - `orders.jsonl`  — the order journal. An `INTENT` (with its deterministic clientOrderId)
 *                     is appended and fsynced BEFORE the order is sent; a `RESULT` closes it
 *                     once the outcome is known (response, exact lookup, or a definitive
 *                     rejection). An intent without a result is ambiguous: it is reconciled
 *                     by clientOrderId before anything else is sent, so a crash or restart
 *                     never sends the same order twice.
 * - `tracking.jsonl` — one live-vs-paper tracking record per executed cycle.
 * - `halt.json`     — kill-switch latch. Written by the bot when it flattens; cleared only
 *                     by `npm run risk:reset -- --trend` (separate file, so the CLI never
 *                     races the bot's state writes).
 */
import path from 'node:path';
import type { PortfolioOrderSide, PortfolioOrderStatus } from '../../../exchange/Exchange';
import type { LegKind } from '../domain/TrendRebalancePlanner';
import { appendJsonLine, readJson, readJsonLines, writeJsonAtomic } from './TrendFiles';

export const TREND_LIVE_STATE_VERSION = 1;
export const TREND_LIVE_DIR = 'live';

export type JournalLeg = LegKind | 'KILL';

export interface TrendOrderIntent {
  readonly type: 'INTENT';
  readonly cycle: string;
  readonly symbol: string;
  readonly leg: JournalLeg;
  readonly seq: number;
  readonly clientOrderId: string;
  readonly side: PortfolioOrderSide;
  readonly quantity: number;
  readonly reduceOnly: boolean;
  readonly orderType: 'MARKET' | 'LIMIT_IOC';
  readonly price?: number;
  /** Reference price used by the planner (mid/mark) for slippage tracking. */
  readonly referencePrice: number;
  readonly sentAtMs: number;
}

export type OrderOutcome = 'FILLED' | 'PARTIAL' | 'EXPIRED' | 'REJECTED' | 'NOT_ACCEPTED';

export interface TrendOrderResult {
  readonly type: 'RESULT';
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly outcome: OrderOutcome;
  readonly status: PortfolioOrderStatus | null;
  readonly orderId: string | null;
  readonly executedQty: number;
  readonly avgPrice: number;
  readonly errorCode: number | string | null;
  readonly via: 'RESPONSE' | 'LOOKUP' | 'ERROR' | 'UNKNOWN_AFTER_GRACE';
  readonly resolvedAtMs: number;
}

export type TrendJournalRecord = TrendOrderIntent | TrendOrderResult;

export interface KnownStop {
  clientOrderId: string;
  algoId: string;
  triggerPrice: number;
  quantity: number;
  side: PortfolioOrderSide;
  placedAtMs: number;
}

export interface TrendLiveState {
  version: number;
  strategy: 'TREND_ENSEMBLE_LIVE';
  environment: string;
  capitalUsdt: number;
  startedAtMs: number;
  /** Account equity (wallet + unrealized) when the book started: PnL is measured from it. */
  baselineAccountEquity: number;
  /** Paper equity when the live book started (tracking baseline). */
  paperEquityAtStart: number | null;
  peakEquity: number;
  dayStart: { day: string; equity: number; lossStopLogged: boolean } | null;
  lastExecutedCycle: string | null;
  lastExecutedTargetDay: string | null;
  lastCycleStatus: string | null;
  /** Symbols whose leverage and margin type were set (once). */
  configuredSymbols: string[];
  stops: Record<string, KnownStop>;
  stopSeq: number;
  lastHaltResetAtMs: number | null;
  updatedAtMs: number;
}

export interface TrendHalt {
  halted: boolean;
  reason?: string;
  atMs?: number;
  detail?: Record<string, unknown>;
  /** Set by `risk:reset -- --trend`. */
  resetAtMs?: number;
  resetReason?: string;
  resetActor?: string;
}

export interface TrendTrackingRecord {
  cycle: string;
  targetDay: string;
  status: string;
  atMs: number;
  liveEquity: number;
  liveReturnSinceStart: number;
  paperEquity: number | null;
  paperReturnSinceLiveStart: number | null;
  /** live − paper cumulative return since the live start. */
  trackingDifference: number | null;
  symbols: Record<
    string,
    {
      targetWeight: number;
      liveWeight: number;
      paperWeight: number | null;
      liveAvgFillPrice: number | null;
      paperPrice: number | null;
      /** Signed cost vs the paper price, in bps (positive = live paid more). */
      fillVsPaperBps: number | null;
      executedQty: number;
    }
  >;
  orders: number;
  tradedNotional: number;
}

export function trendLiveDir(trendDir: string): string {
  return path.join(trendDir, TREND_LIVE_DIR);
}

export class TrendLiveStore {
  readonly stateFile: string;
  readonly ordersFile: string;
  readonly trackingFile: string;
  readonly haltFile: string;

  constructor(readonly dir: string) {
    this.stateFile = path.join(dir, 'state.json');
    this.ordersFile = path.join(dir, 'orders.jsonl');
    this.trackingFile = path.join(dir, 'tracking.jsonl');
    this.haltFile = path.join(dir, 'halt.json');
  }

  loadState(): TrendLiveState | undefined {
    const state = readJson<TrendLiveState>(this.stateFile);
    if (state && state.version !== TREND_LIVE_STATE_VERSION)
      throw new Error(`TREND_LIVE_STATE_VERSION_UNSUPPORTED:${state.version}`);
    return state;
  }

  saveState(state: TrendLiveState): void {
    writeJsonAtomic(this.stateFile, state);
  }

  journal(): TrendJournalRecord[] {
    return readJsonLines<TrendJournalRecord>(this.ordersFile);
  }

  append(record: TrendJournalRecord): void {
    appendJsonLine(this.ordersFile, record);
  }

  appendTracking(record: TrendTrackingRecord): void {
    appendJsonLine(this.trackingFile, record);
  }

  tracking(): TrendTrackingRecord[] {
    return readJsonLines<TrendTrackingRecord>(this.trackingFile);
  }

  loadHalt(): TrendHalt {
    return readJson<TrendHalt>(this.haltFile) ?? { halted: false };
  }

  saveHalt(halt: TrendHalt): void {
    writeJsonAtomic(this.haltFile, halt);
  }
}

/** Intents without a result, oldest first. */
export function pendingIntents(records: readonly TrendJournalRecord[]): TrendOrderIntent[] {
  const resolved = new Set(
    records.filter((r): r is TrendOrderResult => r.type === 'RESULT').map((r) => r.clientOrderId),
  );
  return records.filter(
    (r): r is TrendOrderIntent => r.type === 'INTENT' && !resolved.has(r.clientOrderId),
  );
}

/** Next sequence number of a (cycle, symbol): never reuses an id already journaled. */
export function nextSeq(
  records: readonly TrendJournalRecord[],
  cycle: string,
  symbol: string,
): number {
  let max = 0;
  for (const r of records)
    if (r.type === 'INTENT' && r.cycle === cycle && r.symbol === symbol) max = Math.max(max, r.seq);
  return max + 1;
}

const LEG_CODE: Record<JournalLeg, string> = {
  CLOSE: 'c',
  REDUCE: 'r',
  OPEN: 'o',
  INCREASE: 'i',
  KILL: 'k',
};

/**
 * Deterministic clientOrderId of an order: `te-<cycle>-<SYMBOL>-<leg><seq>`, e.g.
 * `te-20261217-BTCUSDT-o001` (≤ 36 chars, Binance charset). `te-` marks trend ownership.
 */
export function trendClientOrderId(
  cycle: string,
  symbol: string,
  leg: JournalLeg,
  seq: number,
): string {
  const id = `te-${cycle}-${symbol}-${LEG_CODE[leg]}${String(seq).padStart(3, '0')}`;
  if (id.length > 36 || !/^[A-Za-z0-9-]+$/.test(id))
    throw new Error(`TREND_CLIENT_ID_INVALID:${id}`);
  return id;
}

export const TREND_STOP_PREFIX = 'te-sl-';

export function trendStopClientId(cycle: string, symbol: string, seq: number): string {
  const id = `${TREND_STOP_PREFIX}${cycle}-${symbol}-${String(seq % 1000).padStart(3, '0')}`;
  if (id.length > 36) throw new Error(`TREND_STOP_ID_INVALID:${id}`);
  return id;
}
