import type { Logger } from '../observability/Logger';
import type { TradingExchangePort } from '../exchange/Exchange';
import {
  CONSECUTIVE_NET_LOSSES_LATCHED,
  type MicroBurstNetLossLedger,
} from '../persistence/MicroBurstNetLossLedger';
import type { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import type { StateStore } from '../persistence/StateStore';
import type { RuntimeTasks } from '../runtime/RuntimeTasks';
import { isMicroBurstPolicy, isMicroBurstStrategy } from '../strategies/MicroBurstLegacy';
import { isMicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import {
  validMicroBurstSettlementIdentity,
  type MicroBurstSettlementIdentity,
} from '../strategies/micro-burst/domain/MicroBurstSettlement';

export interface SettlementReconcilerDeps {
  /** Durable net-loss ledger; undefined means LIVE entries stay refused. */
  ledger: () => MicroBurstNetLossLedger | undefined;
  exchange: Pick<TradingExchangePort, 'readMicroBurstSettlement'> &
    Partial<Pick<TradingExchangePort, 'getRecentFills'>>;
  states: SymbolStateRegistry;
  /** Configured symbols whose stores always count for pending-safety checks. */
  symbols: readonly string[];
  tasks: RuntimeTasks;
  logger: Logger;
  /** Research bus notified when a real position is known closed. */
  publishClosed?: (tradeId: string, closedAtMs: number) => void;
  /**
   * Records the verified close once (trade history row with the exact net PnL, session
   * risk outcome, exit notification). Daily loss stop and cooldown read these rows.
   */
  recordVerifiedClose?: (input: {
    symbol: string;
    state: ReturnType<StateStore['get']>;
    identity: MicroBurstSettlementIdentity;
    netPnlUsdt: number;
    exitPrice?: number;
  }) => Promise<void>;
  /** Operator alert (Telegram) for a manual close that cannot be attributed in time. */
  alert?: (title: string, body: string) => Promise<void>;
  now?: () => number;
}

/** A flat micro trade without identified close orders waits this long for the stop journal. */
export const EXTERNAL_CLOSE_GRACE_MS = 30_000;
/** After this, an unattributable manual close is escalated (it keeps blocking entries). */
export const EXTERNAL_CLOSE_ATTRIBUTION_WINDOW_MS = 30 * 60_000;

const FLAT_ACCOUNTING_PENDING = 'MICRO_FLAT_ACCOUNTING_PENDING';
export const EXTERNAL_CLOSE_VERIFIED = 'MICRO_EXTERNAL_CLOSE_VERIFIED';

/**
 * Turns every closed micro trade into a verified net PnL in the net-loss ledger
 * (which latches the consecutive-loss halt), and clears the per-symbol
 * "PnL unverified" quarantine only after the ledger accepted the exact evidence.
 * One reconciliation runs at a time; entries are refused while it runs.
 */
export class SettlementReconciler {
  private task?: Promise<void>;
  private readonly escalated = new Set<string>();

  constructor(private readonly deps: SettlementReconcilerDeps) {}

  get reconciling(): boolean {
    return this.task !== undefined;
  }

  /** Why micro entries are blocked by settlement/ledger state, if they are. */
  blockedReason(): string | undefined {
    if (this.task) return 'MICRO_NET_SETTLEMENT_RECONCILING';
    const ledger = this.deps.ledger();
    return ledger
      ? (ledger.snapshot().blockedReason ?? undefined)
      : 'MICRO_NET_LOSS_LEDGER_UNAVAILABLE';
  }

  /** Count and threshold behind a latched consecutive-net-loss halt (for denial details). */
  blockedDetails(): Record<string, unknown> | undefined {
    if (this.task) return undefined;
    const snapshot = this.deps.ledger()?.snapshot();
    if (!snapshot || snapshot.blockedReason !== CONSECUTIVE_NET_LOSSES_LATCHED) return undefined;
    return {
      consecutiveLosses: snapshot.consecutiveLosses,
      maxConsecutiveLosses: snapshot.maxConsecutiveLosses,
    };
  }

  /** Any symbol still needing protection/stop/settlement reconciliation blocks new entries. */
  hasPendingSafety(): boolean {
    if (this.task) return true;
    const stores = new Set<StateStore>(this.deps.states.allStores());
    for (const symbol of this.deps.symbols) stores.add(this.deps.states.forSymbol(symbol));
    return [...stores].some((store) => {
      const state = store.get();
      return (
        state.microProtectionBlocked === true ||
        state.microBurstStopMove !== undefined ||
        state.microStopSubmission !== undefined ||
        state.microStopUncertainty !== undefined ||
        state.microBurstPnlUnverified === true
      );
    });
  }

  reconcile(): Promise<void> {
    const ledger = this.deps.ledger();
    if (this.deps.tasks.stopping || !ledger) return Promise.resolve();
    if (this.task) return this.task;
    const task = this.deps.tasks
      .track(async () => {
        if (!ledger.snapshot().initialized) return;
        for (const [symbol, store] of this.deps.states.entries()) {
          if (this.deps.tasks.stopping) break;
          await this.reconcileSymbol(ledger, symbol, store);
        }
      })
      .finally(() => {
        this.task = undefined;
      });
    this.task = task;
    return task;
  }

  private async reconcileSymbol(
    ledger: MicroBurstNetLossLedger,
    symbol: string,
    store: StateStore,
  ): Promise<void> {
    const state = store.get();
    let identity = state.microBurstSettlement;
    if (
      !identity &&
      state.mode === 'IDLE' &&
      state.positionOwner === 'BOT' &&
      isMicroBurstPolicy(state.lastStrategyVersion) &&
      state.microBurstStopCloseOrderIds?.length &&
      store.flush
    ) {
      const candidate = {
        tradeId: state.lastTradeId ?? '',
        episodeId: state.microBurstEpisodeId ?? '',
        symbol,
        side: state.lastSide!,
        policyVersion: 'MICRO' as const,
        configHash: state.lastConfigHash ?? '',
        codeCommitSha: state.lastCodeCommitSha ?? '',
        entryOrderId: state.lastOrderId ?? '',
        closeOrderIds: state.microBurstStopCloseOrderIds,
        quantity: state.lastEntryQty ?? NaN,
        openedAtMs: state.microBurstEntrySubmittedAtMs ?? NaN,
        closedAtMs: state.lastExitAt ?? NaN,
      };
      if (validMicroBurstSettlementIdentity(candidate)) {
        store.set({ microBurstSettlement: candidate });
        await store.flush();
        identity = candidate;
      }
    }
    if (!identity && store.flush && this.closedOutsideTheBot(state)) {
      const discovered = await this.attributeExternalClose(symbol, state);
      if (discovered && JSON.stringify(store.get()) === JSON.stringify(state)) {
        store.set({ microBurstSettlement: discovered, microBurstExternalClose: true });
        await store.flush();
        this.deps.logger.warn('micro_burst_external_close_attributed', {
          symbol,
          tradeId: discovered.tradeId,
          closeOrderIds: discovered.closeOrderIds,
          closedAtMs: discovered.closedAtMs,
        });
        identity = discovered;
      }
    }
    if (identity) this.deps.publishClosed?.(identity.tradeId, identity.closedAtMs);
    if (!identity || !this.awaitingSettlement(symbol, state, identity) || !store.flush) return;
    try {
      // The critical pending row precedes every exchange await, including failed reads.
      ledger.observe(identity);
      const evidence = await this.deps.exchange.readMicroBurstSettlement?.(identity);
      if (!evidence) return;
      const result = ledger.observe(identity, evidence);
      const current = store.get();
      if (
        result.status !== 'VERIFIED' ||
        current.mode !== 'IDLE' ||
        current.positionOwner !== 'BOT' ||
        current.lastTradeId !== identity.tradeId ||
        current.lastOrderId !== identity.entryOrderId ||
        !isMicroBurstStrategy(current.lastStrategy) ||
        !isMicroBurstPolicy(current.lastStrategyVersion) ||
        current.lastSide !== identity.side ||
        current.lastConfigHash !== identity.configHash ||
        current.lastCodeCommitSha !== identity.codeCommitSha ||
        current.microBurstEpisodeId !== identity.episodeId ||
        current.microBurstTradePolicy !== state.microBurstTradePolicy ||
        JSON.stringify(current.microBurstSettlement) !== JSON.stringify(identity) ||
        ledger.snapshot().pendingSettlements !== 0
      )
        return;
      store.set({
        microBurstPnlUnverified: false,
        microBurstPnlUnverifiedAt: undefined,
        // A manual close is recorded as such, with the verified numbers.
        ...(current.microBurstExternalClose ? { lastExitReason: EXTERNAL_CLOSE_VERIFIED } : {}),
        // The exact entry and close orders were verified on a flat account: an entry
        // marked ambiguous after a protection failure is no longer ambiguous.
        ...(current.marketOpenAmbiguous
          ? { marketOpenAmbiguous: false, marketOpenClientOrderId: undefined }
          : {}),
      });
      try {
        await store.flush();
      } catch (error) {
        if (store.get().lastTradeId === identity.tradeId)
          store.set({
            microBurstPnlUnverified: true,
            microBurstPnlUnverifiedAt: state.microBurstPnlUnverifiedAt,
            lastExitReason: current.lastExitReason,
            ...(current.marketOpenAmbiguous
              ? {
                  marketOpenAmbiguous: true,
                  marketOpenClientOrderId: current.marketOpenClientOrderId,
                }
              : {}),
          });
        throw error;
      }
      this.deps.logger.info('micro_burst_net_settlement_verified', {
        symbol,
        tradeId: identity.tradeId,
        netPnlUsdt: result.netPnlUsdt,
        halted: ledger.snapshot().halted,
      });
      // At most once: after the quarantine is durably cleared, this trade is never
      // awaiting settlement again. A failure here is logged, never re-verified.
      const closeFills = evidence.fills.filter((fill) => fill.orderId !== identity.entryOrderId);
      const closedQuantity = closeFills.reduce((sum, fill) => sum + fill.quantity, 0);
      await this.deps
        .recordVerifiedClose?.({
          symbol,
          state: store.get(),
          identity,
          netPnlUsdt: result.netPnlUsdt,
          exitPrice:
            closedQuantity > 0
              ? closeFills.reduce((sum, fill) => sum + fill.price * fill.quantity, 0) /
                closedQuantity
              : undefined,
        })
        .catch((error: unknown) =>
          this.deps.logger.error('micro_burst_verified_close_not_recorded', {
            symbol,
            tradeId: identity.tradeId,
            error: String(error),
          }),
        );
    } catch {
      // Accounting outages do not stop protection or replay any market mutation.
      this.deps.logger.error('micro_burst_net_settlement_pending', {
        symbol,
        tradeId: identity.tradeId,
      });
    }
  }

  /**
   * The bot saw its micro position go flat (two fresh flat reads, close orders cleaned
   * up) but holds no identified close order: no durable close, no triggered stop. That
   * is a manual close (Binance UI, another tool) or a liquidation.
   */
  private closedOutsideTheBot(state: ReturnType<StateStore['get']>): boolean {
    const now = (this.deps.now ?? Date.now)();
    return (
      state.mode === 'IDLE' &&
      state.positionOwner === 'BOT' &&
      state.microBurstPnlUnverified === true &&
      state.lastExitReason === FLAT_ACCOUNTING_PENDING &&
      !state.microBurstStopCloseOrderIds?.length &&
      isMicroBurstStrategy(state.lastStrategy) &&
      isMicroBurstPolicy(state.lastStrategyVersion) &&
      !!state.lastOrderId &&
      !!state.lastSide &&
      Number.isSafeInteger(state.lastExitAt) &&
      // Leave the stop journal time to publish a triggered stop's close order first.
      now - state.lastExitAt! >= EXTERNAL_CLOSE_GRACE_MS
    );
  }

  /**
   * Attributes the close from the account's own fills: between the entry and the
   * observed flat there must be exactly the entry order's fills (full quantity) and
   * opposite-side fills of other orders for the same total quantity. Anything else
   * (another entry, a partial, missing fills) is not guessed: it stays unverified and
   * is escalated once the bounded window expires.
   */
  private async attributeExternalClose(
    symbol: string,
    state: ReturnType<StateStore['get']>,
  ): Promise<MicroBurstSettlementIdentity | undefined> {
    const now = (this.deps.now ?? Date.now)();
    const tradeId = state.lastTradeId ?? '';
    const openedAtMs = state.microBurstEntrySubmittedAtMs ?? NaN;
    const quantity = state.lastEntryQty ?? NaN;
    let identity: MicroBurstSettlementIdentity | undefined;
    try {
      const fills = this.deps.exchange.getRecentFills
        ? await this.deps.exchange.getRecentFills(symbol, openedAtMs, 1000)
        : [];
      const window = fills.filter((f) => f.time >= openedAtMs && f.time <= state.lastExitAt!);
      const entrySide = state.lastSide === 'LONG' ? 'BUY' : 'SELL';
      const entry = window.filter((f) => f.orderId === state.lastOrderId);
      const closes = window.filter((f) => f.orderId !== state.lastOrderId);
      const total = (rows: typeof window) => rows.reduce((sum, f) => sum + f.qty, 0);
      const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, b);
      if (
        fills.length < 1000 &&
        entry.length &&
        entry.every((f) => f.side === entrySide) &&
        same(total(entry), quantity) &&
        closes.length &&
        closes.every((f) => f.side !== entrySide) &&
        same(total(closes), quantity)
      ) {
        const candidate: MicroBurstSettlementIdentity = {
          tradeId,
          episodeId: state.microBurstEpisodeId ?? '',
          symbol,
          side: state.lastSide!,
          policyVersion: 'MICRO',
          configHash: state.lastConfigHash ?? '',
          codeCommitSha: state.lastCodeCommitSha ?? '',
          entryOrderId: state.lastOrderId!,
          closeOrderIds: [...new Set(closes.map((f) => f.orderId))],
          quantity,
          openedAtMs,
          closedAtMs: Math.max(...closes.map((f) => f.time)),
        };
        if (validMicroBurstSettlementIdentity(candidate)) identity = candidate;
      }
    } catch (error) {
      this.deps.logger.warn('micro_burst_external_close_read_failed', {
        symbol,
        tradeId,
        error: String(error),
      });
    }
    if (
      !identity &&
      now - state.lastExitAt! >= EXTERNAL_CLOSE_ATTRIBUTION_WINDOW_MS &&
      !this.escalated.has(tradeId)
    ) {
      this.escalated.add(tradeId);
      const detail =
        `${symbol} ${tradeId}: la posición se cerró fuera del bot y sus ejecuciones no se ` +
        `pudieron atribuir en ${EXTERNAL_CLOSE_ATTRIBUTION_WINDOW_MS / 60_000} min. ` +
        'Las entradas nuevas siguen bloqueadas (MICRO_SAFETY_RECONCILIATION_PENDING); ver RUNBOOK.';
      this.deps.logger.error('micro_burst_external_close_unattributed', { symbol, tradeId });
      await this.deps.alert?.('Micro: cierre externo sin conciliar', detail).catch(() => undefined);
    }
    return identity;
  }

  /** The persisted state still describes exactly this closed, unverified micro trade. */
  private awaitingSettlement(
    symbol: string,
    state: ReturnType<StateStore['get']>,
    identity: MicroBurstSettlementIdentity,
  ): boolean {
    return (
      state.microBurstPnlUnverified === true &&
      state.mode === 'IDLE' &&
      state.positionOwner === 'BOT' &&
      isMicroBurstStrategy(state.lastStrategy) &&
      isMicroBurstPolicy(state.lastStrategyVersion) &&
      state.lastTradeId === identity.tradeId &&
      state.lastOrderId === identity.entryOrderId &&
      state.lastSide === identity.side &&
      symbol === identity.symbol &&
      state.lastEntryQty === identity.quantity &&
      state.microBurstEntrySubmittedAtMs === identity.openedAtMs &&
      state.microBurstEpisodeId === identity.episodeId &&
      validMicroBurstSettlementIdentity(identity) &&
      isMicroBurstTradePolicy(state.microBurstTradePolicy, {
        strategyId: state.lastStrategy!,
        strategyVersion: state.lastStrategyVersion!,
        configHash: identity.configHash,
        codeCommitSha: identity.codeCommitSha,
      }) &&
      state.lastConfigHash === identity.configHash &&
      state.lastCodeCommitSha === identity.codeCommitSha
    );
  }
}
