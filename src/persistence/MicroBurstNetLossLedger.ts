import Database from 'better-sqlite3';
import {
  validMicroHistoricalIdentity,
  type MicroHistoricalIdentity,
} from '../strategies/micro-burst/domain/MicroHistoricalClose';
import { randomUUID } from 'node:crypto';
import {
  reconcileMicroBurstSettlement,
  reconcileMicroBurstEconomics,
  validMicroBurstSettlementIdentity,
  type MicroBurstSettlementEvidence,
  type MicroBurstSettlementIdentity,
  type MicroBurstSettlementResult,
} from '../strategies/micro-burst/domain/MicroBurstSettlement';
import type { SymbolEntryBlock, SymbolEntryBlocks } from '../risk/SymbolEntryBlocks';

/** Result of an explicit operator reset of the consecutive-loss halt. */
export interface MicroBurstLossResetResult {
  cleared: boolean;
  before: MicroBurstNetLossSnapshot;
  after: MicroBurstNetLossSnapshot;
}

export interface MicroBurstNetLossSnapshot {
  initialized: boolean;
  revision: number;
  epoch: number;
  consecutiveLosses: number;
  halted: boolean;
  pendingSettlements: number;
  blockedReason: string | null;
  /** Configured threshold (`risk.max_consecutive_losses`) that latches the halt. */
  maxConsecutiveLosses: number;
}

/**
 * Reason reported while the consecutive-net-loss halt is latched. Derived from the
 * persisted `halted` flag (never stored), so ledgers written by builds that reported
 * `MICRO_THREE_NET_LOSSES_LATCHED` read back unchanged.
 */
export const CONSECUTIVE_NET_LOSSES_LATCHED = 'CONSECUTIVE_NET_LOSSES_LATCHED';

interface StateRow {
  initialized: number;
  revision: number;
  epoch: number;
  streak: number;
  halted: number;
}

/**
 * Durable, account/environment-specific net-loss ledger for micro-burst.
 *
 * - Every closed trade's verified net PnL is recorded once (cashflows are deduplicated).
 * - `maxConsecutiveLosses` (default 3) consecutive net losses within a UTC day LATCH a halt that blocks new entries.
 * - The halt persists across restarts and UTC midnight; only an explicit operator
 *   action clears it (`npm run risk:reset` or Telegram /reset_risk).
 * - Per-symbol entry blocks after a protective-stop failure live here too
 *   (`micro_symbol_blocks`), so the bot, the CLI and Telegram share one mechanism.
 * - The ledger initializes itself on first use.
 */
export class MicroBurstNetLossLedger implements SymbolEntryBlocks {
  private readonly db: Database.Database;
  private failure: string | null = null;
  private readonly scope: { account: string; environment: string };
  private readonly now: () => number;
  private readonly clockReady: () => Promise<void>;
  private lastClock = 0;
  /** Same-day consecutive net losses that latch the halt (YAML `risk.max_consecutive_losses`). */
  private readonly maxConsecutiveLosses: number;

  constructor(options: {
    databasePath: string;
    account: string;
    environment: string;
    now?: () => number;
    clockReady?: () => Promise<void>;
    maxConsecutiveLosses?: number;
  }) {
    this.maxConsecutiveLosses = options.maxConsecutiveLosses ?? 3;
    if (!Number.isInteger(this.maxConsecutiveLosses) || this.maxConsecutiveLosses < 1)
      throw new Error('MICRO_NET_LOSS_THRESHOLD_INVALID');
    this.scope = { account: options.account, environment: options.environment };
    this.now = options.now ?? Date.now;
    this.clockReady = options.clockReady ?? (() => Promise.resolve());
    if (!Object.values(this.scope).every((v) => typeof v === 'string' && !!v.trim()))
      throw new Error('MICRO_NET_LOSS_SCOPE_REQUIRED');
    this.db = new Database(options.databasePath, { timeout: 5000 });
    try {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = FULL');
      this.db.pragma('foreign_keys = ON');
      if (this.db.pragma('quick_check', { simple: true }) !== 'ok')
        throw new Error('MICRO_NET_LOSS_DATABASE_INVALID');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS micro_loss_meta (id INTEGER PRIMARY KEY CHECK(id = 1), identity TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS micro_loss_state (
          id INTEGER PRIMARY KEY CHECK(id = 1), initialized INTEGER NOT NULL CHECK(initialized IN (0,1)),
          revision INTEGER NOT NULL CHECK(revision >= 0), epoch INTEGER NOT NULL CHECK(epoch >= 0),
          streak INTEGER NOT NULL CHECK(streak >= 0), halted INTEGER NOT NULL CHECK(halted IN (0,1))
        );
        CREATE TABLE IF NOT EXISTS micro_loss_trades (
          trade_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, closed_at INTEGER NOT NULL,
          identity TEXT NOT NULL, evidence TEXT, result TEXT, net REAL,
          conflicted INTEGER NOT NULL DEFAULT 0 CHECK(conflicted IN (0,1))
        );
        CREATE TABLE IF NOT EXISTS micro_loss_refs (
          ref TEXT PRIMARY KEY, trade_id TEXT NOT NULL REFERENCES micro_loss_trades(trade_id)
        );
        CREATE TABLE IF NOT EXISTS micro_loss_commands (
          nonce TEXT PRIMARY KEY, command TEXT NOT NULL, signature TEXT NOT NULL, applied_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS micro_loss_calendar (
          id INTEGER PRIMARY KEY CHECK(id = 1), day_start INTEGER NOT NULL, last_seen INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS micro_loss_rollovers (
          revision INTEGER PRIMARY KEY, from_day INTEGER, to_day INTEGER NOT NULL, observed_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS micro_symbol_blocks (
          symbol TEXT PRIMARY KEY, blocked_at INTEGER NOT NULL, blocked_until INTEGER NOT NULL, reason TEXT NOT NULL
        );
      `);
      // Older builds appended an operator public-key fingerprint (7th element) and used
      // the MICRO_BURST_V1 / CONTEXTUAL_V3 labels; only the scope prefix is compared.
      const identity = [1, this.scope.account, this.scope.environment, 'MICRO_BURST', 'MICRO', 3];
      const legacyIdentity = [...identity];
      legacyIdentity[3] = 'MICRO_BURST_V1';
      legacyIdentity[4] = 'CONTEXTUAL_V3';
      const scopePrefix = (value: unknown[]) => JSON.stringify(value.slice(0, 6));
      this.db
        .transaction(() => {
          const existed = this.db.prepare('SELECT 1 FROM micro_loss_meta WHERE id = 1').get();
          this.db
            .prepare('INSERT OR IGNORE INTO micro_loss_meta VALUES (1, ?)')
            .run(JSON.stringify(identity));
          const saved = this.db
            .prepare('SELECT identity FROM micro_loss_meta WHERE id = 1')
            .get() as { identity: string };
          let savedIdentity: unknown[];
          try {
            savedIdentity = JSON.parse(saved.identity) as unknown[];
          } catch {
            throw new Error('MICRO_NET_LOSS_SCOPE_MISMATCH');
          }
          if (
            !Array.isArray(savedIdentity) ||
            (scopePrefix(savedIdentity) !== scopePrefix(identity) &&
              scopePrefix(savedIdentity) !== scopePrefix(legacyIdentity))
          )
            throw new Error('MICRO_NET_LOSS_SCOPE_MISMATCH');
          if (existed && !this.db.prepare('SELECT 1 FROM micro_loss_state WHERE id = 1').get())
            throw new Error('MICRO_NET_LOSS_STATE_MISSING');
          this.db.prepare('INSERT OR IGNORE INTO micro_loss_state VALUES (1, 0, 0, 0, 0, 0)').run();
          const state = this.db
            .prepare('SELECT initialized FROM micro_loss_state WHERE id = 1')
            .get() as { initialized: number };
          if (!state.initialized) {
            // Automatic first-use initialization (formerly a signed operator command).
            this.recordCommand('INITIALIZE', 'automatic first-use initialization', 'system');
            this.db
              .prepare(
                'UPDATE micro_loss_state SET initialized = 1, revision = revision + 1, epoch = epoch + 1, streak = 0, halted = 0 WHERE id = 1',
              )
              .run();
          }
        })
        .immediate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  async ready(): Promise<void> {
    await this.clockReady();
  }

  snapshot(): MicroBurstNetLossSnapshot {
    try {
      this.db.transaction(() => this.syncUtcDay()).immediate();
      const state = this.db
        .prepare('SELECT * FROM micro_loss_state WHERE id = 1')
        .get() as StateRow;
      const { count } = this.db
        .prepare(
          'SELECT count(*) AS count FROM micro_loss_trades WHERE net IS NULL OR conflicted = 1',
        )
        .get() as { count: number };
      return {
        initialized: state.initialized === 1,
        revision: state.revision,
        epoch: state.epoch,
        consecutiveLosses: state.streak,
        halted: state.halted === 1,
        pendingSettlements: count,
        maxConsecutiveLosses: this.maxConsecutiveLosses,
        blockedReason:
          this.failure ??
          (!state.initialized
            ? 'MICRO_NET_LOSS_NOT_INITIALIZED'
            : state.halted
              ? CONSECUTIVE_NET_LOSSES_LATCHED
              : count
                ? 'MICRO_NET_SETTLEMENT_PENDING'
                : null),
      };
    } catch (error) {
      const clockUnavailable =
        error instanceof Error && error.message === 'MICRO_NET_LOSS_CLOCK_UNAVAILABLE';
      if (!clockUnavailable)
        this.failure ??=
          error instanceof Error && error.message === 'MICRO_NET_LOSS_CLOCK_INVALID'
            ? 'MICRO_NET_LOSS_CLOCK_INVALID'
            : 'MICRO_NET_LOSS_STORAGE_UNAVAILABLE';
      return {
        initialized: false,
        revision: 0,
        epoch: 0,
        consecutiveLosses: 0,
        halted: true,
        pendingSettlements: 0,
        maxConsecutiveLosses: this.maxConsecutiveLosses,
        blockedReason: this.failure ?? 'MICRO_NET_LOSS_CLOCK_UNAVAILABLE',
      };
    }
  }

  /** Missing evidence is a durable pending close, never a zero-PnL observation. */
  observe(
    identity: MicroBurstSettlementIdentity,
    evidence?: MicroBurstSettlementEvidence,
  ): MicroBurstSettlementResult {
    if (!validMicroBurstSettlementIdentity(identity))
      throw new Error('MICRO_SETTLEMENT_IDENTITY_INVALID');
    return this.observeEconomic(identity, evidence);
  }

  /** Historical imports retain original provenance and share cashflow deduplication, not policy authority. */
  observeHistorical(
    identity: MicroHistoricalIdentity,
    evidence: MicroBurstSettlementEvidence,
  ): MicroBurstSettlementResult {
    if (
      !validMicroHistoricalIdentity(identity) ||
      identity.closedAtMs >= Math.floor(this.now() / 86_400_000) * 86_400_000
    )
      throw new Error('MICRO_HISTORICAL_IDENTITY_INVALID');
    return this.observeEconomic(identity, evidence);
  }

  private observeEconomic(
    identity: MicroBurstSettlementIdentity | MicroHistoricalIdentity,
    evidence?: MicroBurstSettlementEvidence,
  ): MicroBurstSettlementResult {
    if (this.failure) throw new Error(this.failure);
    const now = this.now();
    if (identity.closedAtMs > now) throw new Error('MICRO_SETTLEMENT_IDENTITY_INVALID');
    const result: MicroBurstSettlementResult = evidence
      ? reconcileMicroBurstEconomics(identity, evidence)
      : { status: 'UNVERIFIED', netPnlUsdt: null, reason: 'MICRO_SETTLEMENT_EVIDENCE_MISSING' };
    if (evidence && evidence.observedAtMs > now)
      throw new Error('MICRO_SETTLEMENT_FUTURE_EVIDENCE');
    const identityJson = canonical(identity);
    let evidenceJson: string | null = null;
    try {
      evidenceJson = evidence ? canonical(evidence) : null;
      if (evidenceJson && Buffer.byteLength(evidenceJson) > 1_048_576)
        throw new Error('MICRO_SETTLEMENT_EVIDENCE_TOO_LARGE');
    } catch {
      if (result.status === 'VERIFIED') throw new Error('MICRO_SETTLEMENT_NON_JSON_EVIDENCE');
      evidenceJson = null;
      // Invalid numeric evidence remains pending; never coerce NaN to a zero cashflow.
    }
    try {
      return this.db
        .transaction((): MicroBurstSettlementResult => {
          this.syncUtcDay(now, true);
          const state = this.db
            .prepare('SELECT * FROM micro_loss_state WHERE id = 1')
            .get() as StateRow;
          if (!state.initialized) throw new Error('MICRO_NET_LOSS_NOT_INITIALIZED');
          const previous = this.db
            .prepare('SELECT * FROM micro_loss_trades WHERE trade_id = ?')
            .get(identity.tradeId) as
            | { identity: string; evidence: string | null; net: number | null; conflicted: number }
            | undefined;
          const refs =
            evidence && result.status === 'VERIFIED'
              ? [
                  ...evidence.fills.map((fill) => `fill:${identity.symbol}:${fill.id}`),
                  ...evidence.funding.map((funding) => `funding:${funding.id}`),
                ]
              : [];
          const reused = refs.some((ref) => {
            const owner = this.db
              .prepare('SELECT trade_id FROM micro_loss_refs WHERE ref = ?')
              .get(ref) as { trade_id: string } | undefined;
            return owner && owner.trade_id !== identity.tradeId;
          });
          if (!previous) {
            const { count } = this.db
              .prepare('SELECT count(*) AS count FROM micro_loss_trades')
              .get() as { count: number };
            if (count >= 100_000) throw new Error('MICRO_NET_LOSS_CAPACITY_REACHED');
            this.db
              .prepare(
                'INSERT INTO micro_loss_trades (trade_id, epoch, closed_at, identity) VALUES (?, ?, ?, ?)',
              )
              .run(identity.tradeId, state.epoch, identity.closedAtMs, identityJson);
          }
          if (
            reused ||
            previous?.conflicted ||
            (previous && previous.identity !== identityJson) ||
            (previous?.net !== null &&
              previous?.net !== undefined &&
              result.status === 'VERIFIED' &&
              cashflows(JSON.parse(previous.evidence!)) !== cashflows(evidence!))
          ) {
            this.db
              .prepare('UPDATE micro_loss_trades SET conflicted = 1 WHERE trade_id = ?')
              .run(identity.tradeId);
            this.db
              .prepare('UPDATE micro_loss_state SET revision = revision + 1 WHERE id = 1')
              .run();
            return { status: 'UNVERIFIED', netPnlUsdt: null, reason: 'MICRO_SETTLEMENT_CONFLICT' };
          }
          if (previous?.net !== null && previous?.net !== undefined)
            return JSON.parse(
              (
                this.db
                  .prepare('SELECT result FROM micro_loss_trades WHERE trade_id = ?')
                  .get(identity.tradeId) as { result: string }
              ).result,
            ) as MicroBurstSettlementResult;
          if (result.status === 'VERIFIED') {
            this.db
              .prepare(
                'UPDATE micro_loss_trades SET evidence = ?, result = ?, net = ?, closed_at = ? WHERE trade_id = ?',
              )
              .run(
                evidenceJson,
                canonical(result),
                result.netPnlUsdt,
                Math.max(
                  ...evidence!.fills
                    .filter((fill) => fill.orderId !== identity.entryOrderId)
                    .map((fill) => fill.eventTimeMs),
                ),
                identity.tradeId,
              );
            for (const ref of refs)
              this.db
                .prepare('INSERT INTO micro_loss_refs VALUES (?, ?)')
                .run(ref, identity.tradeId);
          } else {
            this.db
              .prepare('UPDATE micro_loss_trades SET evidence = ?, result = ? WHERE trade_id = ?')
              .run(evidenceJson, canonical(result), identity.tradeId);
          }
          const outcomes = this.db
            .prepare(
              'SELECT net FROM micro_loss_trades WHERE epoch = ? AND net IS NOT NULL AND closed_at >= ? AND closed_at < ? ORDER BY closed_at, trade_id',
            )
            .all(
              state.epoch,
              Math.floor(now / 86_400_000) * 86_400_000,
              (Math.floor(now / 86_400_000) + 1) * 86_400_000,
            ) as { net: number }[];
          let streak = 0;
          let halted = state.halted;
          for (const outcome of outcomes) {
            if (outcome.net < 0) streak += 1;
            else if (outcome.net > 0) streak = 0;
            // A later win or corrected chronology cannot release an already observed halt.
            if (streak >= this.maxConsecutiveLosses) halted = 1;
          }
          this.db
            .prepare(
              'UPDATE micro_loss_state SET revision = revision + 1, streak = ?, halted = ? WHERE id = 1',
            )
            .run(streak, halted);
          return result;
        })
        .immediate();
    } catch (error) {
      this.failure = 'MICRO_NET_LOSS_STORAGE_OR_CONTRACT_FAILED';
      throw error;
    }
  }

  /**
   * Explicit operator action: clears a latched consecutive-loss halt and starts a new
   * loss epoch (earlier losses no longer count). Unresolved settlements still block
   * entries on their own until Binance evidence settles them.
   */
  resetLossHalt(input: { reason: string; actor: string }): MicroBurstLossResetResult {
    if (this.failure) throw new Error(this.failure);
    const reason = String(input.reason ?? '').trim();
    const actor = String(input.actor ?? '').trim() || 'unknown';
    if (!reason || reason.length > 1000) throw new Error('MICRO_NET_LOSS_RESET_REASON_REQUIRED');
    const before = this.snapshot();
    if (!before.initialized || !before.halted) return { cleared: false, before, after: before };
    this.db
      .transaction(() => {
        this.recordCommand('RESET_LOSS_HALT', reason, actor);
        this.db
          .prepare(
            'UPDATE micro_loss_state SET revision = revision + 1, epoch = epoch + 1, streak = 0, halted = 0 WHERE id = 1',
          )
          .run();
      })
      .immediate();
    return { cleared: true, before, after: this.snapshot() };
  }

  blockSymbol(block: SymbolEntryBlock): void {
    if (
      !block.symbol.trim() ||
      !Number.isSafeInteger(block.blockedAtMs) ||
      !Number.isSafeInteger(block.blockedUntilMs) ||
      block.blockedUntilMs <= block.blockedAtMs
    )
      throw new Error('MICRO_SYMBOL_BLOCK_INVALID');
    // Never shortens an active block.
    this.db
      .prepare(
        `INSERT INTO micro_symbol_blocks VALUES (?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET blocked_at = excluded.blocked_at,
           blocked_until = excluded.blocked_until, reason = excluded.reason
         WHERE excluded.blocked_until > micro_symbol_blocks.blocked_until`,
      )
      .run(block.symbol, block.blockedAtMs, block.blockedUntilMs, block.reason);
  }

  activeSymbolBlock(symbol: string, nowMs: number): SymbolEntryBlock | null {
    const row = this.db
      .prepare('SELECT * FROM micro_symbol_blocks WHERE symbol = ? AND blocked_until > ?')
      .get(symbol, nowMs) as SymbolBlockRow | undefined;
    return row ? symbolBlock(row) : null;
  }

  activeSymbolBlocks(nowMs: number): SymbolEntryBlock[] {
    const rows = this.db
      .prepare('SELECT * FROM micro_symbol_blocks WHERE blocked_until > ? ORDER BY symbol')
      .all(nowMs) as SymbolBlockRow[];
    return rows.map(symbolBlock);
  }

  /** Explicit operator action: lifts every symbol block (expired rows are purged too). */
  clearSymbolBlocks(input: { reason: string; actor: string; nowMs: number }): string[] {
    const reason = String(input.reason ?? '').trim();
    const actor = String(input.actor ?? '').trim() || 'unknown';
    if (!reason || reason.length > 1000) throw new Error('MICRO_NET_LOSS_RESET_REASON_REQUIRED');
    return this.db
      .transaction(() => {
        const cleared = this.activeSymbolBlocks(input.nowMs).map((block) => block.symbol);
        this.db.prepare('DELETE FROM micro_symbol_blocks').run();
        if (cleared.length)
          this.recordCommand('CLEAR_SYMBOL_BLOCKS', `${reason} [${cleared.join(',')}]`, actor);
        return cleared;
      })
      .immediate();
  }

  /** Audit trail of initialization and resets (newest first). */
  commandHistory(
    limit = 20,
  ): { action: string; reason: string; actor: string; appliedAtMs: number }[] {
    const rows = this.db
      .prepare(
        'SELECT command, applied_at FROM micro_loss_commands ORDER BY applied_at DESC LIMIT ?',
      )
      .all(limit) as { command: string; applied_at: number }[];
    return rows.map((row) => {
      const command = JSON.parse(row.command) as Record<string, unknown>;
      return {
        action: String(command.action ?? 'UNKNOWN'),
        reason: String(command.reason ?? ''),
        actor: String(command.actor ?? 'signed-operator'),
        appliedAtMs: row.applied_at,
      };
    });
  }

  private recordCommand(action: string, reason: string, actor: string): void {
    const appliedAt = Date.now();
    const command = {
      schemaVersion: 2,
      action,
      account: this.scope.account,
      environment: this.scope.environment,
      reason,
      actor,
      issuedAtMs: appliedAt,
    };
    // The legacy `signature` column is NOT NULL; unsigned operator actions store 'UNSIGNED'.
    this.db
      .prepare('INSERT INTO micro_loss_commands VALUES (?, ?, ?, ?)')
      .run(`op-${randomUUID()}`, canonical(command), 'UNSIGNED', appliedAt);
  }

  close(): void {
    this.db.close();
  }

  private syncUtcDay(now = this.now(), persistClock = false): void {
    const calendar = this.db.prepare('SELECT * FROM micro_loss_calendar WHERE id = 1').get() as
      | { day_start: number; last_seen: number }
      | undefined;
    if (
      !Number.isSafeInteger(now) ||
      now < this.lastClock ||
      (calendar && now < calendar.last_seen)
    ) {
      this.failure = 'MICRO_NET_LOSS_CLOCK_INVALID';
      throw new Error(this.failure);
    }
    this.lastClock = now;
    const day = Math.floor(now / 86_400_000) * 86_400_000;
    if (!calendar || calendar.day_start !== day) {
      if (!calendar) {
        const historical = this.db
          .prepare(
            'SELECT trade_id, identity, evidence FROM micro_loss_trades WHERE net IS NOT NULL',
          )
          .all() as { trade_id: string; identity: string; evidence: string }[];
        for (const trade of historical) {
          const identity = JSON.parse(trade.identity) as
            | MicroBurstSettlementIdentity
            | MicroHistoricalIdentity;
          const evidence = JSON.parse(trade.evidence) as MicroBurstSettlementEvidence;
          const result =
            'provenance' in identity && validMicroHistoricalIdentity(identity)
              ? reconcileMicroBurstEconomics(identity, evidence)
              : reconcileMicroBurstSettlement(identity as MicroBurstSettlementIdentity, evidence);
          if (result.status !== 'VERIFIED') throw new Error('MICRO_NET_LOSS_HISTORY_INVALID');
          const closedAt = Math.max(
            ...evidence.fills
              .filter((fill) => fill.orderId !== identity.entryOrderId)
              .map((fill) => fill.eventTimeMs),
          );
          this.db
            .prepare('UPDATE micro_loss_trades SET closed_at = ? WHERE trade_id = ?')
            .run(closedAt, trade.trade_id);
        }
      }
      const state = this.db
        .prepare('SELECT * FROM micro_loss_state WHERE id = 1')
        .get() as StateRow;
      const outcomes = this.db
        .prepare(
          'SELECT net FROM micro_loss_trades WHERE epoch = ? AND net IS NOT NULL AND closed_at >= ? AND closed_at < ? ORDER BY closed_at, trade_id',
        )
        .all(state.epoch, day, day + 86_400_000) as { net: number }[];
      // The daily streak counter rolls over with the UTC day, but a latched halt does NOT:
      // it persists until an explicit operator reset (resetLossHalt).
      let streak = 0;
      let halted = state.halted;
      for (const outcome of outcomes) {
        if (outcome.net < 0) streak += 1;
        else if (outcome.net > 0) streak = 0;
        if (streak >= this.maxConsecutiveLosses) halted = 1;
      }
      if (state.initialized) {
        this.db
          .prepare(
            'UPDATE micro_loss_state SET revision = revision + 1, streak = ?, halted = ? WHERE id = 1',
          )
          .run(streak, halted);
        this.db
          .prepare('INSERT INTO micro_loss_rollovers VALUES (?, ?, ?, ?)')
          .run(state.revision + 1, calendar?.day_start ?? null, day, now);
      }
    }
    if (!calendar || calendar.day_start !== day || persistClock)
      this.db.prepare('INSERT OR REPLACE INTO micro_loss_calendar VALUES (1, ?, ?)').run(day, now);
  }
}

interface SymbolBlockRow {
  symbol: string;
  blocked_at: number;
  blocked_until: number;
  reason: string;
}

function symbolBlock(row: SymbolBlockRow): SymbolEntryBlock {
  return {
    symbol: row.symbol,
    blockedAtMs: row.blocked_at,
    blockedUntilMs: row.blocked_until,
    reason: row.reason,
  };
}

function cashflows(evidence: MicroBurstSettlementEvidence): string {
  return canonical({
    fills: [...evidence.fills].sort((a, b) => a.id.localeCompare(b.id)),
    funding: [...evidence.funding].sort((a, b) => a.id.localeCompare(b.id)),
  });
}

function canonical(value: unknown): string {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  throw new Error('MICRO_SETTLEMENT_NON_JSON_EVIDENCE');
}
