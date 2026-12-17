import fs from 'fs';
import fsPromises, { type FileHandle } from 'fs/promises';
import path from 'path';
import { type StateStore } from './StateStore';
import { type BotState } from '../shared/types';
import type { Logger } from '../observability/Logger';

import { globalStatePath, symbolStateDir, symbolStateFileName } from './StateLayout';

const defaultState: BotState = { mode: 'IDLE' };

function ensureDir(directory: string) {
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
}

/**
 * JSON state on disk: the account-wide store (`<data_dir>/state/global.json`) and one
 * store per symbol (`<data_dir>/state/symbols/<SYMBOL>.json`, via `forSymbol`). Older
 * file names are moved here by the layout migration before any store is opened.
 */
export class FsStateStore implements StateStore {
  private readonly symbolStores = new Map<string, FsStateStore>();
  private readonly directory: string;
  private memoryCache: BotState;
  private savePromise: Promise<void> | null = null;
  private pendingSave: boolean = false;
  private saveError: unknown;

  /** Account-wide store of `dataDir` (`runtime.data_dir`); symbol stores via `forSymbol`. */
  static forDataDir(dataDir: string, logger?: Pick<Logger, 'error'>): FsStateStore {
    return new FsStateStore(globalStatePath(dataDir), symbolStateDir(dataDir), logger);
  }

  constructor(
    /** Absolute path of this store's JSON file. */
    private readonly statePath: string,
    /** Directory of the per-symbol stores; undefined for a symbol store. */
    private readonly symbolDir?: string,
    /** Background save failures are reported here (the composition root always injects it). */
    private readonly logger?: Pick<Logger, 'error'>,
  ) {
    this.directory = path.dirname(statePath);
    // Synchronous initial load (startup only).
    try {
      ensureDir(this.directory);
      if (fs.existsSync(this.statePath)) {
        const raw = fs.readFileSync(this.statePath, 'utf8');
        this.memoryCache = parseState(raw);
      } else {
        this.memoryCache = { ...defaultState };
      }
    } catch (err) {
      const failure = new Error('BOT_STATE_LOAD_FAILED');
      (failure as Error & { cause?: unknown }).cause = err;
      throw failure;
    }
  }

  get(): BotState {
    // Lectura instantánea desde RAM (0ms de latencia)
    return { ...this.memoryCache };
  }

  set(patch: Partial<BotState>): BotState {
    // Update in memory
    const next = { ...this.memoryCache, ...patch };
    this.memoryCache = next;

    // Schedule async write
    this.scheduleDiskWrite();

    return next;
  }

  reset(): void {
    this.memoryCache = { ...defaultState };
    this.scheduleDiskWrite();
  }

  forSymbol(symbol: string): FsStateStore {
    if (!this.symbolDir) throw new Error('STATE_STORE_HAS_NO_SYMBOL_STORES');
    const fileName = symbolStateFileName(symbol);
    let store = this.symbolStores.get(fileName);
    if (!store) {
      store = new FsStateStore(path.join(this.symbolDir, fileName), undefined, this.logger);
      this.symbolStores.set(fileName, store);
    }
    return store;
  }

  /**
   * Mecanismo de escritura no bloqueante con debounce simple.
   * Si ya estamos guardando, marcamos 'pendingSave' para guardar de nuevo al terminar.
   */
  private scheduleDiskWrite(): void {
    if (this.savePromise) {
      this.pendingSave = true;
      return;
    }

    this.savePromise = this.writeState().finally(() => {
      this.savePromise = null;
      if (this.pendingSave) {
        this.pendingSave = false;
        this.scheduleDiskWrite();
      }
    });
    void this.savePromise.catch(() => undefined);
  }

  async flush(): Promise<void> {
    while (this.savePromise || this.pendingSave) {
      if (!this.savePromise) {
        this.pendingSave = false;
        this.scheduleDiskWrite();
      }
      await this.savePromise;
    }
    if (this.saveError) {
      const error = this.saveError;
      this.saveError = undefined;
      throw error;
    }
  }

  private async writeState(): Promise<void> {
    const tempPath = `${this.statePath}.tmp`;
    const data = JSON.stringify(this.memoryCache, null, 2);
    let file: FileHandle | undefined;
    try {
      file = await fsPromises.open(tempPath, 'w');
      await file.writeFile(data, 'utf8');
      await file.sync();
      await file.close();
      file = undefined;
      await fsPromises.rename(tempPath, this.statePath);
      const directory = await fsPromises.open(this.directory, 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (err) {
      this.saveError = err;
      this.logger?.error('state_save_failed', { path: this.statePath, error: String(err) });
      throw err;
    } finally {
      await file?.close().catch(() => undefined);
    }
  }
}

function parseState(raw: string): BotState {
  const state = JSON.parse(raw) as Partial<BotState>;
  if (
    !state ||
    typeof state !== 'object' ||
    Array.isArray(state) ||
    !['IDLE', 'LONG_RIDE', 'SHORT_RIDE'].includes(state.mode ?? '')
  ) {
    throw new Error('BOT_STATE_INVALID');
  }
  const dailyRisk = state.dailyRisk;
  if (
    state.recoveredEntryMutationId !== undefined &&
    (typeof state.recoveredEntryMutationId !== 'string' || !state.recoveredEntryMutationId.trim())
  ) {
    throw new Error('BOT_STATE_INVALID_RECOVERED_ENTRY');
  }
  if (
    state.microProtectionBlocked !== undefined &&
    typeof state.microProtectionBlocked !== 'boolean'
  ) {
    throw new Error('BOT_STATE_INVALID_MICRO_PROTECTION');
  }
  if (state.microStopSubmission !== undefined) {
    const pending = state.microStopSubmission;
    if (
      !pending ||
      typeof pending !== 'object' ||
      Array.isArray(pending) ||
      !Number.isFinite(pending.attemptedAt) ||
      pending.attemptedAt < 0 ||
      !Number.isFinite(pending.stopPrice) ||
      pending.stopPrice <= 0 ||
      (pending.tradeId !== undefined && typeof pending.tradeId !== 'string')
    ) {
      throw new Error('BOT_STATE_INVALID_MICRO_STOP_SUBMISSION');
    }
  }
  if (state.microStopUncertainty !== undefined) {
    const pending = state.microStopUncertainty;
    if (
      !pending ||
      typeof pending !== 'object' ||
      Array.isArray(pending) ||
      typeof pending.tradeId !== 'string' ||
      !pending.tradeId.trim() ||
      pending.tradeId !== state.lastTradeId ||
      typeof pending.entryOrderId !== 'string' ||
      !pending.entryOrderId.trim() ||
      pending.entryOrderId !== state.lastOrderId ||
      typeof pending.clientOrderId !== 'string' ||
      !/^bot_sl_[a-f0-9]{28}$/.test(pending.clientOrderId) ||
      !Number.isSafeInteger(pending.startedAt) ||
      pending.startedAt < 0 ||
      !Number.isSafeInteger(pending.deadlineAt) ||
      pending.deadlineAt <= pending.startedAt ||
      typeof pending.recoveryRequested !== 'boolean'
    ) {
      throw new Error('BOT_STATE_INVALID_MICRO_STOP_UNCERTAINTY');
    }
  }
  if (
    dailyRisk !== undefined &&
    (!Number.isInteger(dailyRisk.dayKey) ||
      !Number.isInteger(dailyRisk.tradesToday) ||
      dailyRisk.tradesToday < 0 ||
      (dailyRisk.dailyStartBalance !== undefined &&
        dailyRisk.dailyStartBalance !== null &&
        (!Number.isFinite(dailyRisk.dailyStartBalance) || dailyRisk.dailyStartBalance <= 0)) ||
      !dailyRisk.strategyTradesToday ||
      typeof dailyRisk.strategyTradesToday !== 'object' ||
      Array.isArray(dailyRisk.strategyTradesToday) ||
      Object.entries(dailyRisk.strategyTradesToday).some(
        ([strategyId, count]) =>
          // Retired strategy ids stay accepted so state persisted before the
          // micro-only runtime still loads.
          !['AEGIS_TURBO', 'MOMENTUM_RIDE', 'MICRO_BURST', 'MICRO_BURST_V1'].includes(strategyId) ||
          !Number.isInteger(count) ||
          (count as number) < 0,
      ))
  ) {
    throw new Error('BOT_STATE_INVALID');
  }
  if (dailyRisk && 'MICRO_BURST_V1' in dailyRisk.strategyTradesToday) {
    const counts = dailyRisk.strategyTradesToday as Record<string, number>;
    counts.MICRO_BURST = (counts.MICRO_BURST ?? 0) + counts.MICRO_BURST_V1;
    delete counts.MICRO_BURST_V1;
  }
  return state as BotState;
}
