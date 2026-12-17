/**
 * Durable state of the trend-ensemble paper portfolio, in `<data_dir>/trend-ensemble/`:
 *
 * - `state.json` — the book (cash, quantities, last marks), the first decision day, the
 *   last processed day and running totals. Replaced atomically after each day.
 * - `days.jsonl` — one record per processed day (targets, fills, funding, equity at the
 *   close). Appended (fsync) BEFORE the state is replaced, so a crash in between leaves a
 *   record for a day the state does not cover yet: it is ignored on load and rewritten
 *   when the day is processed again (readers keep the last record per day, up to
 *   `lastProcessedDayMs`).
 */
import path from 'node:path';
import type { PaperBookState, PaperFill, FundingAccrual } from '../domain/TrendPaperBook';
import { appendJsonLine, readJson, readJsonLines, writeJsonAtomic } from './TrendFiles';

export const TREND_STATE_VERSION = 1;

export interface TrendPaperTotals {
  fees: number;
  slippage: number;
  funding: number;
  tradedNotional: number;
  fills: number;
}

export interface TrendPaperState {
  version: number;
  strategy: 'TREND_ENSEMBLE';
  candidateId: string;
  definitionHash: string;
  symbols: string[];
  paperEquityUsdt: number;
  /** Open time of the first decision day (the paper portfolio starts at its close). */
  firstDecisionDayMs: number;
  lastProcessedDayMs: number;
  book: PaperBookState;
  totals: TrendPaperTotals;
  peakEquity: number;
  lastEquity: number;
  updatedAtMs: number;
}

export type ExecutionPriceSource = 'NEXT_DAY_KLINE_OPEN' | 'PANEL_OPEN' | 'FORWARD_FILL';

export interface TrendDayRecord {
  version: number;
  day: string;
  dayOpenMs: number;
  closeTimeMs: number;
  /** Equity at the close of the day (after funding and mark to market). */
  equity: number;
  /** Return of the day (equity / previous close equity − 1); 0 on the first day. */
  dailyReturn: number;
  drawdown: number;
  grossExposure: number;
  netExposure: number;
  funding: FundingAccrual[];
  fundingPaid: number;
  targets: {
    signals: Record<string, number>;
    weights: Record<string, number>;
    grossExposure: number;
  };
  execution: {
    /** Open time of the next day: when the targets are filled. */
    timeMs: number;
    prices: Record<string, number | null>;
    priceSources: Record<string, ExecutionPriceSource | null>;
    /** Local time each live open price was read (catch-up days use the panel open). */
    observedAtMs: Record<string, number | null>;
    equityAtOpen: number;
    fills: PaperFill[];
    heldInBand: string[];
    unpriced: string[];
    fees: number;
    slippage: number;
    tradedNotional: number;
  };
  positionsAfter: Record<string, number>;
  cashAfter: number;
  processedAtMs: number;
}

export class TrendPaperStore {
  readonly stateFile: string;
  readonly daysFile: string;

  constructor(readonly dir: string) {
    this.stateFile = path.join(dir, 'state.json');
    this.daysFile = path.join(dir, 'days.jsonl');
  }

  loadState(): TrendPaperState | undefined {
    const state = readJson<TrendPaperState>(this.stateFile);
    if (state && state.version !== TREND_STATE_VERSION)
      throw new Error(`TREND_STATE_VERSION_UNSUPPORTED:${state.version}`);
    return state;
  }

  /** Day records covered by the state, one per day (last write wins), oldest first. */
  loadDays(state = this.loadState()): TrendDayRecord[] {
    if (!state) return [];
    return readTrendDays(this.daysFile, state.lastProcessedDayMs);
  }

  /** Records one processed day: journal first, then the state that covers it. */
  commitDay(record: TrendDayRecord, state: TrendPaperState): void {
    appendJsonLine(this.daysFile, record);
    writeJsonAtomic(this.stateFile, state);
  }
}

export function readTrendDays(daysFile: string, throughDayMs: number): TrendDayRecord[] {
  const byDay = new Map<number, TrendDayRecord>();
  for (const record of readJsonLines<TrendDayRecord>(daysFile)) {
    if (record.dayOpenMs <= throughDayMs) byDay.set(record.dayOpenMs, record);
  }
  return [...byDay.values()].sort((a, b) => a.dayOpenMs - b.dayOpenMs);
}
