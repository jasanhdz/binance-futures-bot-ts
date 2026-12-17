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
  exchange: Pick<TradingExchangePort, 'readMicroBurstSettlement'>;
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
}

/**
 * Turns every closed micro trade into a verified net PnL in the net-loss ledger
 * (which latches the consecutive-loss halt), and clears the per-symbol
 * "PnL unverified" quarantine only after the ledger accepted the exact evidence.
 * One reconciliation runs at a time; entries are refused while it runs.
 */
export class SettlementReconciler {
  private task?: Promise<void>;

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
      store.set({ microBurstPnlUnverified: false, microBurstPnlUnverifiedAt: undefined });
      try {
        await store.flush();
      } catch (error) {
        if (store.get().lastTradeId === identity.tradeId)
          store.set({
            microBurstPnlUnverified: true,
            microBurstPnlUnverifiedAt: state.microBurstPnlUnverifiedAt,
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
