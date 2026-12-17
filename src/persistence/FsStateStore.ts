import fs from 'fs';
import fsPromises, { type FileHandle } from 'fs/promises';
import path from 'path';
import { type StateStore } from './StateStore';
import { type BotState } from '../shared/types';
import type { Logger } from '../observability/Logger';

import { defaultRuntimePaths } from '../config/paths';

const defaultState: BotState = { mode: 'IDLE' };

function ensureDir(directory: string) {
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
}

function sanitizeKey(key: string) {
  return key.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

export class FsStateStore implements StateStore {
  private readonly symbolStores = new Map<string, FsStateStore>();
  private readonly statePath: string;
  private memoryCache: BotState;
  private savePromise: Promise<void> | null = null;
  private pendingSave: boolean = false;
  private saveError: unknown;

  constructor(
    private readonly key: string = 'default',
    private readonly scope = 'prod',
    /** Absolute directory (`runtime.data_dir`). */
    private readonly baseDir = defaultRuntimePaths().dataDir,
    /** Background save failures are reported here (the composition root always injects it). */
    private readonly logger?: Pick<Logger, 'error'>,
  ) {
    const scopeSuffix = this.scope ? `_${sanitizeKey(this.scope)}` : '';
    const keySuffix = key === 'default' ? '' : `_${sanitizeKey(key)}`;
    this.statePath = path.join(baseDir, `state${scopeSuffix}${keySuffix}.json`);

    // Carga inicial SÍNCRONA (solo al arrancar el bot, esto está bien)
    try {
      ensureDir(baseDir);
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
    const key = sanitizeKey(symbol);
    let store = this.symbolStores.get(key);
    if (!store) {
      store = new FsStateStore(`${this.key}_${key}`, this.scope, this.baseDir, this.logger);
      this.symbolStores.set(key, store);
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
      const directory = await fsPromises.open(this.baseDir, 'r');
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
