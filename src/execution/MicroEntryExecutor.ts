/**
 * Live micro-burst entry flow: admission → risk sizing plan → durable execution →
 * ownership persistence → history. Also owns the last check before an order is
 * sent (`isEntryCurrent`), which re-validates admission and book freshness.
 *
 * Concurrency: one entry per symbol (KeyedMutex); other symbols are never blocked.
 * How many positions may be open at once is the RiskEngine's decision.
 */
import type { Logger } from '../observability/Logger';
import type { SymbolEntryBlock, SymbolEntryBlocks } from '../risk/SymbolEntryBlocks';
import type { EntryGateDiagnostics } from '../observability/EntryGateDiagnostics';
import type { TradingExchangePort, USDTAccountSnapshot } from '../exchange/Exchange';
import type { TradingSettings } from '../config/TradingSettings';
import type { StrategyIdentity } from '../strategies/StrategyIdentity';
import type {
  StrategyExecutionIntent,
  StrategyExecutionResult,
} from '../strategies/StrategyExecution';
import type { MicroBurstLiveEntryRequest } from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import type { OrderBookSnapshot } from '../strategies/micro-burst/domain/MicroBurstTypes';
import { createMicroBurstExecutionIntent } from '../strategies/micro-burst/domain/MicroBurstExecutionIntentFactory';
import { createMicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import { MICRO_RISK_SIZED_POSITION_FRACTION } from '../strategies/micro-burst/domain/MicroBurstContextualRiskPolicy';
import type { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';
import type { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import type { StateStore } from '../persistence/StateStore';
import {
  type TradeHistoryLogger,
  generateStrategyTradeId,
} from '../persistence/TradeHistoryLogger';
import type { RiskEngine } from '../risk/RiskEngine';
import type { StrategyRiskSessionService } from '../risk/StrategyRiskSessionService';
import type { RuntimeTasks } from '../runtime/RuntimeTasks';
import type { KeyedMutex } from '../shared/KeyedMutex';
import type { TradeNotifier } from '../notifications/TradeNotifier';
import { publishReconciledMicroEntry } from './MicroEntryProspectiveReport';
import {
  finalValidationSample,
  logMicroTradeOpen,
  persistOpenedMicroPosition,
} from './MicroEntryRecords';

type MicroTradePolicy = ReturnType<typeof createMicroBurstTradePolicy>;
type FailedExecution = Exclude<StrategyExecutionResult, { status: 'OPENED' }>;

export interface MicroEntryExecutorDeps {
  settings: Pick<TradingSettings, 'getMicroBurstConfig' | 'getMicroBurstProvenance'>;
  identity: StrategyIdentity;
  exchange: TradingExchangePort;
  logger: Logger;
  /** Durable journals; their blocked state closes admission. */
  coordinators: {
    entry: { blockedReason(): string | undefined };
    stop: { blockedReason(): string | undefined };
    close: { blockedReason(): string | undefined };
  };
  /** The execution port (durable entry + stop placement). */
  execute: (intent: StrategyExecutionIntent) => Promise<StrategyExecutionResult>;
  market: {
    validateMicroBurstEntryMarket(
      intent: StrategyExecutionIntent,
      quantity: number,
    ): string | undefined;
    readMicroBurstExecutionBook(symbol: string): OrderBookSnapshot | undefined;
  };
  risk: RiskEngine;
  settlement: {
    blockedReason(): string | undefined;
    /** Extra denial details (e.g. loss count and threshold of a latched halt). */
    blockedDetails?(): Record<string, unknown> | undefined;
    hasPendingSafety(): boolean;
    reconciling: boolean;
  };
  states: SymbolStateRegistry;
  tasks: RuntimeTasks;
  locks: KeyedMutex;
  notifier: TradeNotifier;
  admissionDiagnostics: Pick<EntryGateDiagnostics, 'record'>;
  historyLogger: Pick<TradeHistoryLogger, 'logTradeOpen'>;
  riskSession: Pick<StrategyRiskSessionService, 'recordConfirmedOpen'>;
  prospective?: MicroBurstProspectiveExitEventBus;
  prolongedAfterMs?: number;
  /**
   * Market reduce-only close through the durable close coordinator, used when a
   * fresh position's protective stop was definitively rejected or never confirmed.
   */
  closeUnprotected?: (symbol: string, store: StateStore) => Promise<boolean>;
  /** `execution.block_symbol_after_stop_failure_ms`: entry block after such a failure. */
  blockSymbolAfterStopFailureMs?: number;
  /** Durable per-symbol entry blocks (the net-loss ledger), shared with risk:reset and /reset_risk. */
  symbolBlocks: SymbolEntryBlocks;
  now?: () => number;
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export class MicroEntryExecutor {
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: MicroEntryExecutorDeps) {}

  /** True while an entry for `symbol` is between admission and persisted ownership. */
  isEntryInFlight(symbol: string): boolean {
    return this.inFlight.has(symbol);
  }

  async open(request: MicroBurstLiveEntryRequest): Promise<boolean> {
    if (!this.deps.tasks.acceptingEntries) {
      this.deny(request, 'ENTRY_ADMISSION_CLOSED');
      return false;
    }
    const timer = setTimeout(() => {
      this.deps.notifier.entryOutcome(
        {
          ...this.sample(request),
          reason: 'MICRO_PREPARATION_PROLONGED',
          orderState: 'PENDING',
        },
        'PREPARATION_PROLONGED',
      );
    }, this.deps.prolongedAfterMs ?? 15_000);
    timer.unref?.();
    try {
      return await this.deps.tasks.track(() => this.openTask(request));
    } finally {
      clearTimeout(timer);
    }
  }

  private async openTask(request: MicroBurstLiveEntryRequest): Promise<boolean> {
    const { deps } = this;
    if (!deps.tasks.acceptingEntries) return this.deny(request, 'ENTRY_ADMISSION_CLOSED');
    const blocked = deps.settlement.blockedReason();
    if (blocked) return this.deny(request, blocked, deps.settlement.blockedDetails?.() ?? {});
    const config = deps.settings.getMicroBurstConfig();
    const exchange = deps.exchange;
    if (
      !exchange.readMicroBurstEntryRisk ||
      !exchange.readMicroBurstExitCosts ||
      !exchange.readMicroBurstSettlement ||
      !exchange.readTriggeredStop ||
      !exchange.readFreshActivePosition
    )
      return this.deny(request, 'MICRO_CONTEXTUAL_EXECUTION_CAPABILITIES_REQUIRED');
    if (
      !config.contextualRisk ||
      request.strategyVersion !== 'MICRO' ||
      deps.identity.strategyVersion !== 'MICRO' ||
      typeof request.diagnostics.episodeId !== 'string' ||
      !request.diagnostics.episodeId.trim()
    )
      return this.deny(request, 'MICRO_CONTEXTUAL_LIVE_IDENTITY_REQUIRED');
    const policy = createMicroBurstTradePolicy(
      deps.identity,
      config.contextualRisk,
      config.exitPolicy,
    );
    // Live orders are allowed iff `bot.mode: live` and the symbol is enabled.
    if (
      !config.enabled ||
      config.mode !== 'LIVE' ||
      config.symbols[request.symbol]?.enabled !== true
    ) {
      const provenance = deps.settings.getMicroBurstProvenance(config);
      return this.deny(request, 'MICRO_BURST_LIVE_MODE_NOT_ENABLED', {
        mode: config.mode,
        codeCommitSha: provenance.codeCommitSha,
        configHash: provenance.configHash,
      });
    }

    if (this.inFlight.has(request.symbol)) return this.deny(request, 'MICRO_BURST_ENTRY_IN_FLIGHT');
    // Per-symbol lock shared with supervision/recovery: never blocks other symbols.
    const releaseLock = deps.locks.tryAcquire(request.symbol);
    if (!releaseLock) return this.deny(request, 'MICRO_SYMBOL_BUSY');
    const slot = deps.risk.reserveEntry(request.symbol);
    if (!slot.acquired) {
      releaseLock();
      return this.deny(request, slot.reason);
    }
    this.inFlight.add(request.symbol);
    try {
      return await this.admitAndExecute(request, policy);
    } finally {
      slot.release();
      this.inFlight.delete(request.symbol);
      releaseLock();
    }
  }

  private async admitAndExecute(
    request: MicroBurstLiveEntryRequest,
    policy: MicroTradePolicy,
  ): Promise<boolean> {
    const { deps } = this;
    const symbolState = deps.states.forSymbol(request.symbol);
    let symbolBlock: SymbolEntryBlock | null;
    try {
      symbolBlock = deps.symbolBlocks.activeSymbolBlock(request.symbol, this.now());
    } catch (error) {
      return this.deny(request, 'SYMBOL_BLOCK_STATE_UNAVAILABLE', { error: String(error) });
    }
    if (symbolBlock)
      return this.deny(request, 'SYMBOL_BLOCKED_AFTER_STOP_FAILURE', {
        blockedUntil: symbolBlock.blockedUntilMs,
        blockedReason: symbolBlock.reason,
      });
    if (symbolState.get().microBurstPnlUnverified === true) {
      const sample = {
        ...this.sample(request),
        reason: 'PREVIOUS_CLOSE_PNL_UNVERIFIED',
        quarantinedAt: symbolState.get().microBurstPnlUnverifiedAt,
      };
      deps.admissionDiagnostics.record('admission', sample.reason, sample);
      deps.logger.error('micro_burst_live_entry_denied', sample);
      deps.notifier.entryOutcome(sample, 'PRE_SEND_BLOCKED');
      return false;
    }
    if (deps.settlement.hasPendingSafety())
      return this.deny(request, 'MICRO_SAFETY_RECONCILIATION_PENDING');

    const exchangeHasPosition = await deps.exchange.hasOpenPosition(request.symbol, 'ANY');
    const walletBalance = await deps.exchange.getUSDTBalance();
    const account = await this.readAccount(walletBalance);
    const equity = account.equityTotal ?? account.walletBalance ?? walletBalance;
    const admission = await deps.risk.assessEntry({
      symbol: request.symbol,
      requestedAt: request.requestedAt,
      symbolHasPosition: symbolState.get().mode !== 'IDLE' || exchangeHasPosition,
      equity,
    });
    if (!admission.allowed) return this.deny(request, admission.reason);

    const plan = await this.planLeverage(request, policy, equity, account, walletBalance);
    if (!plan.ok) return this.deny(request, plan.reason);

    const tradeId = generateStrategyTradeId('MICRO_BURST', request.symbol);
    const decisionId = this.decisionId(request);
    deps.admissionDiagnostics.record('admission', 'ALLOWED', {
      symbol: request.symbol,
      decisionId,
    });
    deps.logger.info('micro_burst_live_entry_admitted', {
      symbol: request.symbol,
      side: request.side,
      decisionId,
      tradeId,
      leverage: plan.leverage,
      plannedNotional: plan.notional,
    });
    const execution = await deps.execute(
      createMicroBurstExecutionIntent({
        identity: deps.identity,
        symbol: request.symbol,
        signalSnapshotAtMs: Number(request.diagnostics.signalSnapshotAtMs),
        inputFreshness: request.diagnostics.inputFreshness,
        side: request.side,
        leverage: plan.leverage,
        positionFraction: MICRO_RISK_SIZED_POSITION_FRACTION,
        stopInvalidationPrice: request.structuralStopPrice,
        targetPrice: request.destinationPrice,
        requestedAt: request.requestedAt,
        tradeId,
        signalId: request.signalId,
        contextualPolicy: policy,
        episodeId: String(request.diagnostics.episodeId),
      }),
    );
    if (execution.status !== 'OPENED') {
      this.handleNotOpened(request, policy, execution, symbolState, tradeId, plan.leverage);
      await this.closeIfUnprotected(request, execution, symbolState);
      return false;
    }
    await persistOpenedMicroPosition(
      deps.identity,
      request,
      policy,
      execution,
      symbolState,
      tradeId,
      plan.leverage,
    );
    deps.riskSession.recordConfirmedOpen({
      strategyId: 'MICRO_BURST',
      openedAt: execution.openedAt,
    });
    await logMicroTradeOpen(deps.historyLogger, deps.identity, request, execution, tradeId);
    void publishReconciledMicroEntry(
      {
        exchange: deps.exchange,
        logger: deps.logger,
        identity: deps.identity,
        bus: deps.prospective,
        enabled: deps.settings.getMicroBurstConfig().prospectiveValidation?.enabled === true,
      },
      request,
      execution,
    );
    deps.logger.warn('micro_burst_live_entry_opened', {
      symbol: request.symbol,
      side: request.side,
      decisionId,
      tradeId,
      leverage: execution.leverage,
      trailingEnabled: false,
    });
    return true;
  }

  /**
   * Smallest leverage (≤ risk.max_leverage) that fits the risk-sized notional in the
   * available balance. The final size is recomputed from exchange evidence after the
   * leverage is set (MicroBurstLiveSizing), never above this plan's leverage.
   */
  private async planLeverage(
    request: MicroBurstLiveEntryRequest,
    policy: MicroTradePolicy,
    equity: number,
    account: USDTAccountSnapshot,
    walletBalance: number,
  ): Promise<{ ok: true; leverage: number; notional: number } | { ok: false; reason: string }> {
    const book = this.deps.market.readMicroBurstExecutionBook(request.symbol);
    const depth = request.side === 'LONG' ? book?.askDepth : book?.bidDepth;
    if (!depth?.length) return { ok: false, reason: 'MICRO_EXECUTABLE_DEPTH_INSUFFICIENT' };
    const prices = depth.map((level) => level.price);
    const entryPrice = request.side === 'LONG' ? Math.max(...prices) : Math.min(...prices);
    const filters = await this.deps.exchange.getSymbolFilters(
      request.symbol,
      policy.risk.maxLeverage,
    );
    const available = finite(account.availableBalance)
      ? Math.min(walletBalance, account.availableBalance)
      : walletBalance;
    const plan = this.deps.risk.planPosition({
      side: request.side,
      equity,
      availableBalance: available,
      entryPrice,
      stopPrice: request.structuralStopPrice,
      stepSize: filters.stepSize,
      minNotional: filters.minNotional,
      maxNotional: filters.notionalCap,
    });
    if (!plan.valid) return { ok: false, reason: `MICRO_SIZING_${plan.reason}` };
    if (plan.leverage > policy.risk.maxLeverage)
      return { ok: false, reason: 'MICRO_LEVERAGE_NOT_APPROVED' };
    return { ok: true, leverage: plan.leverage, notional: plan.notional };
  }

  /** Last admission check, run right before the prepared order is sent. */
  isEntryCurrent(intent: StrategyExecutionIntent, quantity: number): boolean {
    const { deps } = this;
    const admitted =
      deps.tasks.acceptingEntries &&
      !deps.tasks.stopping &&
      !deps.settlement.reconciling &&
      !deps.coordinators.stop.blockedReason() &&
      !deps.coordinators.close.blockedReason() &&
      intent.identity.strategyId === 'MICRO_BURST';
    if (!admitted) return false;
    if (intent.identity.strategyVersion === 'MICRO') {
      if (deps.settlement.blockedReason()) return false;
      const cfg = deps.settings.getMicroBurstConfig();
      if (
        !cfg.enabled ||
        cfg.mode !== 'LIVE' ||
        cfg.symbols[intent.symbol]?.enabled !== true ||
        cfg.exitPolicy?.contextualPolicyVersion !== 'MICRO'
      )
        return false;
    }
    const validationAtMs = Date.now();
    const reason = deps.market.validateMicroBurstEntryMarket(intent, quantity);
    const book = deps.market.readMicroBurstExecutionBook(intent.symbol);
    const validationSample = finalValidationSample(intent, quantity, book, validationAtMs);
    const validationElapsedMs = Date.now() - validationAtMs;
    if (reason) {
      deps.notifier.entryDenied({
        ...validationSample,
        reason,
        validationElapsedMs,
        admissionElapsedMs: validationAtMs - intent.requestedAt,
      });
    } else {
      deps.logger.info('micro_burst_entry_final_validation_passed', {
        ...validationSample,
        validationElapsedMs,
      });
    }
    return reason === undefined;
  }

  private handleNotOpened(
    request: MicroBurstLiveEntryRequest,
    policy: MicroTradePolicy,
    execution: FailedExecution,
    symbolState: StateStore,
    tradeId: string,
    leverage: number,
  ): void {
    const { deps } = this;
    const metadata = execution.metadata as Record<string, unknown>;
    const decisionId = this.decisionId(request);
    const positionStillOpen = metadata.positionStillOpen === true;
    if (positionStillOpen || typeof metadata.emergencyCloseError === 'string') {
      symbolState.set({ marketOpenAmbiguous: true, marketOpenClientOrderId: undefined });
      if (positionStillOpen) {
        // Preserve execution ownership even when emergency recovery fails.
        symbolState.set({
          mode: request.side === 'LONG' ? 'LONG_RIDE' : 'SHORT_RIDE',
          positionOwner: 'BOT',
          tradeOrigin: 'BOT',
          ownershipStatus: 'VERIFIED',
          eligibleForBotMetrics: false,
          metricsExclusionReason: 'ENTRY_RECOVERY_PENDING',
          lastStrategy: 'MICRO_BURST',
          lastTradeId: tradeId,
          lastStrategyVersion: 'MICRO',
          lastConfigHash: deps.identity.configHash,
          lastCodeCommitSha: deps.identity.codeCommitSha,
          lastStrategyFreezeState: deps.identity.freezeState,
          microBurstTradePolicy: policy,
          microBurstEpisodeId: String(request.diagnostics.episodeId),
          microBurstEntrySubmittedAtMs: request.requestedAt,
          microBurstSettlement: undefined,
          microBurstStopCloseOrderIds: undefined,
          microBurstExternalClose: undefined,
          microBurstPnlUnverified: true,
          lastOrderId: typeof metadata.orderId === 'string' ? metadata.orderId : undefined,
          lastSide: request.side,
          lastEntryPrice: Number(metadata.entryPrice) || undefined,
          lastEntryQty: Number(metadata.quantity) || undefined,
          lastEntryAt: request.requestedAt,
          lastLeverage: leverage,
          lastStopPrice: request.structuralStopPrice,
          microBurstStructuralStopPrice: request.structuralStopPrice,
          microBurstDestinationPrice: request.destinationPrice,
        });
      }
    }
    if (positionStillOpen) {
      deps.logger.warn('micro_burst_live_entry_protection_pending', {
        symbol: request.symbol,
        side: request.side,
        decisionId,
        tradeId,
        status: execution.status,
        reason: execution.reason,
        reasonDetail: metadata.reasonDetail,
        admissionElapsedMs: Date.now() - request.requestedAt,
        failureStage: metadata.failureStage,
        positionStillOpen: true,
        protectionPending: metadata.protectionPending,
        orderId: metadata.orderId,
        entryPrice: metadata.entryPrice,
        quantity: metadata.quantity,
      });
      // Owned and blocked for recovery, but not a confirmed entry until protection
      // has been reconciled and the normal open path completes.
      deps.notifier.entryOutcome(
        {
          ...this.sample(request),
          reason: 'MICRO_ENTRY_PROTECTION_PENDING',
          orderState: 'OPEN',
          orderSent: true,
        },
        'PROTECTION_PENDING',
      );
      return;
    }
    deps.logger.warn('micro_burst_live_entry_not_opened', {
      symbol: request.symbol,
      side: request.side,
      decisionId,
      tradeId,
      status: execution.status,
      reason: execution.reason,
      reasonDetail: metadata.reasonDetail,
      sizingReason: metadata.sizingReason,
      wallet: metadata.wallet,
      availableWallet: metadata.availableWallet,
      requestedNotional: metadata.requestedNotional,
      minNotional: metadata.minNotional,
      admissionElapsedMs: Date.now() - request.requestedAt,
      failureStage: metadata.failureStage,
      positionStillOpen,
      protectionPending: metadata.protectionPending,
    });
    const admissionElapsedMs = Date.now() - request.requestedAt;
    if (admissionElapsedMs > (deps.prolongedAfterMs ?? 15_000))
      deps.notifier.entryOutcome(
        {
          ...this.sample(request),
          reason: 'MICRO_PREPARATION_PROLONGED',
          admissionElapsedMs,
          orderSent: false,
        },
        'PREPARATION_PROLONGED',
      );
    deps.notifier.entryOutcome(
      {
        ...this.sample(request),
        reason: execution.reason,
        reasonDetail: metadata.reasonDetail,
        admissionElapsedMs,
        orderSent: metadata.marketOpenTransportAttempted === true,
      },
      metadata.marketOpenTransportAttempted === true
        ? 'SEND_OR_RECONCILIATION'
        : 'PRE_SEND_BLOCKED',
    );
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * The position is open but its protective stop was definitively rejected or not
   * confirmed within execution.max_unprotected_ms: close it now (durable market
   * reduce-only close, while this entry still holds the symbol lock), alert, and
   * block new entries on the symbol for block_symbol_after_stop_failure_ms or until
   * an operator /reset_risk. If the close cannot complete here, the owned state
   * keeps the position under supervision, which retries the close/protection.
   */
  private async closeIfUnprotected(
    request: MicroBurstLiveEntryRequest,
    execution: FailedExecution,
    symbolState: StateStore,
  ): Promise<void> {
    const metadata = execution.metadata as Record<string, unknown>;
    if (metadata.positionStillOpen !== true) return;
    if (metadata.stopRejected !== true && metadata.unprotectedTimeout !== true) return;
    const { deps } = this;
    const reason =
      metadata.stopRejected === true
        ? `STOP_REJECTED_${String(metadata.stopRejectCode ?? 'UNKNOWN')}`
        : 'STOP_UNCONFIRMED_TIMEOUT';
    const blockMs = deps.blockSymbolAfterStopFailureMs ?? 3_600_000;
    const blockedAt = this.now();
    const blockedUntil = blockedAt + blockMs;
    if (blockMs > 0) {
      try {
        deps.symbolBlocks.blockSymbol({
          symbol: request.symbol,
          blockedAtMs: blockedAt,
          blockedUntilMs: blockedUntil,
          reason,
        });
      } catch (error) {
        deps.logger.error('micro_burst_symbol_block_persist_failed', {
          symbol: request.symbol,
          error: String(error),
        });
      }
    }
    const sample = {
      ...this.sample(request),
      reason: 'MICRO_UNPROTECTED_POSITION_CLOSING',
      reasonDetail: reason,
      orderState: 'OPEN',
      orderSent: true,
      blockedUntil,
    };
    deps.logger.error('micro_burst_unprotected_position_closing', sample);
    deps.notifier.entryOutcome(sample, 'PROTECTION_FAILED');
    let closed = false;
    try {
      closed = (await deps.closeUnprotected?.(request.symbol, symbolState)) === true;
    } catch (error) {
      deps.logger.error('micro_burst_unprotected_close_failed', {
        symbol: request.symbol,
        error: String(error),
      });
    }
    if (closed && symbolState.get().mode === 'IDLE' && symbolState.get().lastOrderId) {
      // The entry order is identified and its position was closed by the durable close:
      // nothing is ambiguous any more. Leaving the flag would block this symbol forever
      // (MARKET_OPEN_AMBIGUOUS), even after the stop-failure block expires or is reset.
      symbolState.set({ marketOpenAmbiguous: false, marketOpenClientOrderId: undefined });
    }
    deps.logger[closed ? 'warn' : 'error'](
      closed ? 'micro_burst_unprotected_position_closed' : 'micro_burst_unprotected_close_pending',
      { symbol: request.symbol, side: request.side, reason, blockedUntil },
    );
    void deps.notifier.error(
      request.symbol,
      closed ? 'UNPROTECTED_POSITION_CLOSED' : 'UNPROTECTED_POSITION_CLOSE_PENDING',
      `${reason}; entries blocked until ${new Date(blockedUntil).toISOString()}`,
    );
  }

  private async readAccount(walletFallback: number): Promise<USDTAccountSnapshot> {
    const reader = this.deps.exchange.getUSDTAccountSnapshot;
    if (typeof reader !== 'function') return { walletBalance: walletFallback };
    try {
      const snapshot = await reader.call(this.deps.exchange);
      const pick = (value: unknown) => (finite(value) ? value : undefined);
      return {
        walletBalance: pick(snapshot.walletBalance) ?? walletFallback,
        availableBalance: pick(snapshot.availableBalance),
        unrealizedPnlTotal: pick(snapshot.unrealizedPnlTotal),
        equityTotal: pick(snapshot.equityTotal),
      };
    } catch (error) {
      this.deps.logger.warn('entry_account_snapshot_unavailable', { error: String(error) });
      return { walletBalance: walletFallback };
    }
  }

  private decisionId(request: MicroBurstLiveEntryRequest): string | null {
    return typeof request.diagnostics?.decisionId === 'string'
      ? request.diagnostics.decisionId
      : null;
  }

  private sample(request: MicroBurstLiveEntryRequest): Record<string, unknown> {
    return {
      symbol: request.symbol,
      side: request.side,
      decisionId: this.decisionId(request),
      admissionElapsedMs: Date.now() - request.requestedAt,
    };
  }

  private deny(
    request: MicroBurstLiveEntryRequest,
    reason: string,
    extra: Record<string, unknown> = {},
  ): false {
    this.deps.notifier.entryDenied({ ...this.sample(request), reason, ...extra });
    return false;
  }
}
