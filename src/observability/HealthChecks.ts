/**
 * Health model shared by `GET /ready` and the AlertMonitor.
 *
 * `HealthInputs` is a point-in-time snapshot (collected by HealthProbe from the
 * runtime diagnostics, the server clock and the filesystem); `evaluateReadiness`
 * is pure: same inputs, same verdict. The alert monitor reads the same inputs
 * with its own (duration-based) thresholds.
 */

export interface SymbolMarketHealth {
  readonly symbol: string;
  /** False when no market-data stream was acquired for the symbol (not monitored). */
  readonly subscribed: boolean;
  /** Every acquired stream of the symbol is open. */
  readonly streamsOpen: boolean;
  /** Age of the newest market-data observation (book, trade or stream message); undefined = none. */
  readonly dataAgeMs?: number;
}

/** A daily portfolio strategy (trend-ensemble shadow), from BotRuntime diagnostics. */
export interface PortfolioStrategyHealth {
  readonly name: string;
  /** Set when the strategy disabled itself (unreadable state, incompatible definition...). */
  readonly disabledReason?: string;
  readonly lastRunAtMs?: number;
  /** PROCESSED, UP_TO_DATE, NOT_READY, DISABLED or BUSY. */
  readonly lastRunStatus?: string;
  /** 00:00 UTC of the last daily bar the paper portfolio processed. */
  readonly lastProcessedDayMs?: number;
}

export interface StorageHealth {
  /** `journals` (runtime.data_dir/runtime) or `logs` (logging.dir). */
  readonly label: string;
  readonly path: string;
  readonly writable: boolean;
  readonly error?: string;
  /** Bytes available to this (unprivileged) process on the filesystem. */
  readonly freeBytes?: number;
  readonly totalBytes?: number;
}

export interface ClockHealthInput {
  readonly offsetMs: number;
  readonly lastSyncAtMs?: number;
  readonly syncs: number;
}

export interface RuntimeHealthInput {
  /** TradingRuntimeProgress.status (CONSTRUCTED, STARTING, RUNNING, STOPPING, FAILED). */
  readonly status: string;
  readonly startedAtMs: number;
  readonly loopStartedAtMs?: number;
  readonly lastLoopTickAtMs?: number;
}

export interface HealthInputs {
  readonly nowMs: number;
  readonly runtime: RuntimeHealthInput;
  readonly marketData: {
    /** The shared market-data runtime exists (strategy runtime started). */
    readonly initialized: boolean;
    readonly symbols: readonly SymbolMarketHealth[];
  };
  /**
   * Effective micro-burst mode is not `off` (it is the only WebSocket market-data consumer).
   * Undefined = assume active.
   */
  readonly microBurstActive?: boolean;
  /** Daily portfolio strategies (informational; they use REST, not market-data streams). */
  readonly portfolios?: readonly PortfolioStrategyHealth[];
  /** Undefined when the exchange exposes no server clock. */
  readonly clock?: ClockHealthInput;
  readonly storage: readonly StorageHealth[];
}

export interface ReadinessThresholds {
  readonly marketDataMaxAgeMs: number;
  readonly loopStalledMs: number;
  readonly clockMaxOffsetMs: number;
  readonly clockSyncMaxAgeMs: number;
  readonly diskMinFreeBytes: number;
}

export interface HealthCheck {
  readonly name: string;
  readonly ok: boolean;
  /** Machine-readable cause when not ok (or a note such as NOT_AVAILABLE). */
  readonly reason?: string;
  readonly detail?: Record<string, unknown>;
}

export interface ReadinessReport {
  readonly ready: boolean;
  readonly checks: readonly HealthCheck[];
}

export function lastLoopActivityMs(runtime: RuntimeHealthInput): number | undefined {
  return runtime.lastLoopTickAtMs ?? runtime.loopStartedAtMs;
}

export function evaluateReadiness(
  inputs: HealthInputs,
  thresholds: ReadinessThresholds,
): ReadinessReport {
  const { nowMs, runtime, marketData, clock } = inputs;
  const checks: HealthCheck[] = [];
  checks.push(
    runtime.status === 'RUNNING'
      ? { name: 'runtime', ok: true }
      : { name: 'runtime', ok: false, reason: `RUNTIME_${runtime.status}` },
  );

  const loopAt = lastLoopActivityMs(runtime);
  if (loopAt === undefined) checks.push({ name: 'loop', ok: false, reason: 'LOOP_NOT_STARTED' });
  else {
    const ageMs = nowMs - loopAt;
    checks.push({
      name: 'loop',
      ok: ageMs <= thresholds.loopStalledMs,
      ...(ageMs > thresholds.loopStalledMs ? { reason: 'LOOP_STALLED' } : {}),
      detail: { lastTickAgeMs: ageMs },
    });
  }

  if (!marketData.initialized)
    checks.push(
      inputs.microBurstActive === false
        ? { name: 'market_data', ok: true, reason: 'NOT_REQUIRED_MICRO_BURST_OFF' }
        : { name: 'market_data', ok: false, reason: 'MARKET_DATA_NOT_INITIALIZED' },
    );
  const subscribed = marketData.symbols.filter((symbol) => symbol.subscribed);
  for (const symbol of subscribed) {
    const fresh =
      symbol.dataAgeMs !== undefined && symbol.dataAgeMs <= thresholds.marketDataMaxAgeMs;
    checks.push({
      name: `market_data:${symbol.symbol}`,
      ok: fresh,
      ...(fresh
        ? {}
        : { reason: symbol.dataAgeMs === undefined ? 'NO_MARKET_DATA' : 'MARKET_DATA_STALE' }),
      detail: { dataAgeMs: symbol.dataAgeMs ?? null },
    });
  }
  const disconnected = subscribed.filter((symbol) => !symbol.streamsOpen).map((s) => s.symbol);
  checks.push({
    name: 'websocket',
    ok: disconnected.length === 0,
    ...(disconnected.length ? { reason: 'WEBSOCKET_NOT_OPEN' } : {}),
    detail: { subscribedSymbols: subscribed.length, disconnected },
  });

  checks.push(clockCheck(nowMs, clock, thresholds));
  for (const portfolio of inputs.portfolios ?? []) checks.push(portfolioCheck(nowMs, portfolio));

  for (const storage of inputs.storage) {
    const lowSpace =
      storage.freeBytes !== undefined && storage.freeBytes < thresholds.diskMinFreeBytes;
    checks.push({
      name: `storage:${storage.label}`,
      ok: storage.writable && !lowSpace,
      ...(!storage.writable
        ? { reason: 'NOT_WRITABLE' }
        : lowSpace
          ? { reason: 'LOW_DISK_SPACE' }
          : {}),
      detail: {
        path: storage.path,
        freeMb: storage.freeBytes === undefined ? null : Math.floor(storage.freeBytes / 1_048_576),
        ...(storage.error ? { error: storage.error } : {}),
      },
    });
  }
  return { ready: checks.every((check) => check.ok), checks };
}

/**
 * Informational (always ok): a shadow paper portfolio never gates readiness; its staleness
 * and self-disable are surfaced by the AlertMonitor instead.
 */
function portfolioCheck(nowMs: number, portfolio: PortfolioStrategyHealth): HealthCheck {
  return {
    name: `strategy:${portfolio.name}`,
    ok: true,
    ...(portfolio.disabledReason ? { reason: 'DISABLED' } : {}),
    detail: {
      disabledReason: portfolio.disabledReason ?? null,
      lastRunStatus: portfolio.lastRunStatus ?? null,
      lastRunAgeMs: portfolio.lastRunAtMs === undefined ? null : nowMs - portfolio.lastRunAtMs,
      lastProcessedDay:
        portfolio.lastProcessedDayMs === undefined
          ? null
          : new Date(portfolio.lastProcessedDayMs).toISOString().slice(0, 10),
    },
  };
}

function clockCheck(
  nowMs: number,
  clock: ClockHealthInput | undefined,
  thresholds: Pick<ReadinessThresholds, 'clockMaxOffsetMs' | 'clockSyncMaxAgeMs'>,
): HealthCheck {
  if (!clock) return { name: 'clock', ok: true, reason: 'NOT_AVAILABLE' };
  const reason = clockProblem(nowMs, clock, thresholds);
  return {
    name: 'clock',
    ok: reason === undefined,
    ...(reason ? { reason } : {}),
    detail: {
      offsetMs: Math.round(clock.offsetMs),
      syncs: clock.syncs,
      lastSyncAgeMs: clock.lastSyncAtMs === undefined ? null : nowMs - clock.lastSyncAtMs,
    },
  };
}

/** CLOCK_NOT_SYNCED (no successful sync yet), CLOCK_SYNC_STALE or CLOCK_OFFSET_TOO_LARGE. */
export function clockProblem(
  nowMs: number,
  clock: ClockHealthInput,
  thresholds: Pick<ReadinessThresholds, 'clockMaxOffsetMs' | 'clockSyncMaxAgeMs'>,
): string | undefined {
  if (clock.syncs === 0 || clock.lastSyncAtMs === undefined) return 'CLOCK_NOT_SYNCED';
  if (nowMs - clock.lastSyncAtMs > thresholds.clockSyncMaxAgeMs) return 'CLOCK_SYNC_STALE';
  if (Math.abs(clock.offsetMs) > thresholds.clockMaxOffsetMs) return 'CLOCK_OFFSET_TOO_LARGE';
  return undefined;
}

// ─── parsing of BotRuntime.getMarketDataDiagnostics() ───────────────────────

type Loose = Record<string, unknown> | undefined;

function record(value: unknown): Loose {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `portfolioStrategies` snapshots (BotRuntime diagnostics) → PortfolioStrategyHealth. */
export function portfoliosFromDiagnostics(
  diagnostics: Record<string, unknown>,
): PortfolioStrategyHealth[] {
  const snapshots = record(diagnostics.portfolioStrategies);
  if (!snapshots) return [];
  return Object.entries(snapshots).map(([name, raw]): PortfolioStrategyHealth => {
    const snapshot = record(raw);
    const lastRun = record(snapshot?.lastRun);
    const day = snapshot?.lastProcessedDay;
    const dayMs = typeof day === 'string' ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
    return {
      name,
      ...(typeof snapshot?.disabledReason === 'string'
        ? { disabledReason: snapshot.disabledReason }
        : {}),
      ...(finite(lastRun?.atMs) !== undefined ? { lastRunAtMs: finite(lastRun?.atMs) } : {}),
      ...(typeof lastRun?.status === 'string' ? { lastRunStatus: lastRun.status } : {}),
      ...(Number.isFinite(dayMs) ? { lastProcessedDayMs: dayMs } : {}),
    };
  });
}

/** Runtime progress + market-data rows from the diagnostics document (defensive parsing). */
export function healthFromDiagnostics(
  diagnostics: Record<string, unknown>,
  universe: readonly string[],
): Pick<HealthInputs, 'runtime' | 'marketData' | 'portfolios'> {
  const progress = record(diagnostics.runtimeProgress);
  const supervision = record(diagnostics.supervision);
  const ticks = [finite(progress?.lastLoopTickAtMs), finite(supervision?.lastTickAtMs)].filter(
    (value): value is number => value !== undefined,
  );
  const runtime: RuntimeHealthInput = {
    status: typeof progress?.status === 'string' ? progress.status : 'UNKNOWN',
    startedAtMs: finite(progress?.startedAtMs) ?? 0,
    loopStartedAtMs: finite(progress?.loopStartedAtMs),
    lastLoopTickAtMs: ticks.length ? Math.max(...ticks) : undefined,
  };
  const initialized = diagnostics.status === 'READY';
  const rows = Array.isArray(diagnostics.symbols) ? diagnostics.symbols.map(record) : [];
  const bySymbol = new Map<string, Record<string, unknown>>();
  for (const row of rows)
    if (row && typeof row.symbol === 'string') bySymbol.set(row.symbol.toUpperCase(), row);
  const symbols = universe.map((raw): SymbolMarketHealth => {
    const symbol = raw.toUpperCase();
    const row = bySymbol.get(symbol);
    const streams = record(row?.streams);
    const acquired = [record(streams?.orderBook), record(streams?.aggTrades)].filter(
      (stream): stream is Record<string, unknown> => stream !== undefined,
    );
    const ages = [
      finite(record(row?.orderBook)?.lastUpdateAgeMs),
      finite(record(row?.aggTrades)?.lastTradeAgeMs),
      ...acquired.map((stream) => finite(stream.lastMessageAgeMs)),
    ].filter((value): value is number => value !== undefined);
    return {
      symbol,
      subscribed: acquired.length > 0,
      streamsOpen: acquired.length > 0 && acquired.every((stream) => stream.status === 'open'),
      ...(ages.length ? { dataAgeMs: Math.min(...ages) } : {}),
    };
  });
  return {
    runtime,
    marketData: { initialized, symbols },
    portfolios: portfoliosFromDiagnostics(diagnostics),
  };
}
