/**
 * Live micro-burst order execution: one already-approved entry intent becomes a
 * durable market entry plus its durable protective stop.
 *
 *   validate intent → leverage/margin (cached, no REST when unchanged) → final
 *   evidence-backed size → refuse if a position already exists → durable market
 *   order (RESULT response: executedQty/avgPrice/status) → position cross-check →
 *   durable stop → OPENED
 *
 * Protection failures:
 *  - definitive stop rejection (e.g. -2021 "would immediately trigger") → returned
 *    as BRACKETS_FAILED with `stopRejected`; the caller closes through the durable
 *    close coordinator and blocks the symbol;
 *  - ambiguous stop (lost ACK / not yet visible) → a fast watcher re-checks every
 *    `unprotectedCheckIntervalMs`; still unconfirmed after `maxUnprotectedMs` →
 *    BRACKETS_FAILED with `unprotectedTimeout` (same close + block handling).
 *    The unprotected time runs from the moment the fill is known (`entry_filled`), and a
 *    confirmation counts only if it is observed within `maxUnprotectedMs`: a lookup that
 *    started before the limit but answered after it is too late
 *    (`initial_stop_confirmed_late`), so the limit is never stretched by REST latency.
 *
 * No strategy policy is evaluated here; entry admission lives in MicroEntryExecutor.
 */
import { roundToStep } from '../shared/stepMath';
import { createHash } from 'node:crypto';
import {
  definiteEntryRejectionCode,
  type DurableEntryCoordinator,
} from './DurableEntryCoordinator';
import type { DurableStopCoordinator } from './DurableStopCoordinator';
import { isMicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import type { MicroBurstLiveSizingResult } from '../strategies/micro-burst/application/MicroBurstLiveSizing';
import { roundQuantityDown } from '../risk/SizingEngine';
import type { PositionInfo, SymbolFilters, TradingExchangePort } from '../exchange/Exchange';
import type { Logger } from '../observability/Logger';
import type {
  StrategyExecutionIntent,
  StrategyExecutionPort,
  StrategyExecutionResult,
} from '../strategies/StrategyExecution';

type EntryReceipt = {
  avgPrice: number;
  orderId: string;
  executedQty?: number;
  status?: string;
};

export interface OrderExecutionConfig {
  /** Final, evidence-backed size at exactly `intent.leverage` (MicroBurstLiveSizing). */
  sizeEntry: (
    intent: StrategyExecutionIntent,
    filters: SymbolFilters,
  ) => Promise<MicroBurstLiveSizingResult>;
  entryCoordinator: Pick<DurableEntryCoordinator, 'withLiveHandoff' | 'execute' | 'blockedReason'>;
  stopCoordinator: Pick<DurableStopCoordinator, 'supervise' | 'blockedReason' | 'stopRejection'>;
  /** Position cross-check after the fill: attempts and the delay before each retry. */
  confirmationAttempts: number;
  confirmationDelaysMs: number[];
  marketOpenAmbiguityDelaysMs?: number[];
  /** Fast watcher for an ambiguous initial stop (`execution.unprotected_check_interval_ms`). */
  unprotectedCheckIntervalMs?: number;
  /** Give up on an unconfirmed initial stop after this long (`execution.max_unprotected_ms`). */
  maxUnprotectedMs?: number;
  isMarketOpenAmbiguous?: (symbol: string) => boolean;
  markMarketOpenAmbiguous?: (symbol: string, clientOrderId: string) => void;
  clearMarketOpenAmbiguity?: (symbol: string) => void;
  /** Captures ownership before awaits; entry permission is separate from protecting an opened position. */
  captureProtectionIdentity?: (intent: StrategyExecutionIntent) => () => boolean;
  isEntryCurrent?: (intent: StrategyExecutionIntent, quantity: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Local clock: durations (unprotected time, watcher deadlines). */
  now?: () => number;
  /**
   * Exchange clock for evidence sealed with server time (risk evidence `observedAtMs`).
   * Defaults to the exchange port's `exchangeNow()`, then the local clock.
   */
  exchangeNow?: () => number;
}

const TERMINAL_UNFILLED = new Set(['EXPIRED', 'CANCELED', 'REJECTED', 'EXPIRED_IN_MATCH']);

export class OrderExecutionService implements StrategyExecutionPort {
  private readonly ambiguousSymbols = new Set<string>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly exchangeNow: () => number;

  constructor(
    private readonly exchange: TradingExchangePort,
    private readonly logger: Logger,
    private readonly config: OrderExecutionConfig,
  ) {
    this.sleep = config.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = config.now ?? Date.now;
    this.exchangeNow =
      config.exchangeNow ??
      (typeof exchange.exchangeNow === 'function'
        ? () => exchange.exchangeNow!()
        : (config.now ?? Date.now));
  }

  async execute(intent: StrategyExecutionIntent): Promise<StrategyExecutionResult> {
    return this.config.entryCoordinator.withLiveHandoff(() => this.executeLive(intent));
  }

  private async executeLive(intent: StrategyExecutionIntent): Promise<StrategyExecutionResult> {
    if (intent.identity.strategyId !== 'MICRO_BURST' || intent.identity.strategyVersion !== 'MICRO')
      return denied(intent, 'STRATEGY_NOT_LIVE', {
        reasonDetail: 'ONLY_MICRO_BURST_HAS_EXECUTION_AUTHORITY',
      });
    if (!isMicroBurstTradePolicy(intent.metadata.contextualPolicy, intent.identity))
      return denied(intent, 'STRATEGY_IDENTITY_INVALID', {
        reasonDetail: 'MICRO_CONTEXTUAL_POLICY_UNVERIFIED',
      });
    const policy = intent.metadata.contextualPolicy;
    const protectionIdentity = this.config.captureProtectionIdentity?.(intent) ?? (() => true);
    const baseMetadata: Record<string, unknown> = {
      strategyId: intent.identity.strategyId,
      strategyVersion: intent.identity.strategyVersion,
      strategyHash: intent.identity.strategyHash,
      configHash: intent.identity.configHash,
      codeCommitSha: intent.identity.codeCommitSha,
      requestedAt: intent.requestedAt,
      ...intent.metadata,
    };
    const entryBlocked =
      this.config.entryCoordinator.blockedReason() ?? this.config.stopCoordinator.blockedReason();
    if (entryBlocked)
      return denied(intent, 'SHARED_SAFETY_DENIED', {
        ...baseMetadata,
        reasonDetail: entryBlocked,
      });
    if (
      this.ambiguousSymbols.has(intent.symbol) ||
      this.config.isMarketOpenAmbiguous?.(intent.symbol) === true
    )
      return failed(intent, 'MARKET_OPEN_AMBIGUOUS', {
        ...baseMetadata,
        reasonDetail: 'symbol_blocked_pending_market_open_reconciliation',
      });
    const invalid = invalidIntent(intent);
    if (invalid) return denied(intent, invalid.reason, { ...baseMetadata, ...invalid.metadata });

    let opened = false;
    let openedQuantity = 0;
    let openedSideMode: PositionInfo['sideMode'] = 'BOTH';
    let marketOpenTransportAttempted = false;
    let failureStage: 'POSITION_CONFIRMATION' | 'PROTECTION' | 'EXCHANGE' | undefined;
    const entryMutations: Array<{ operationId: string; mutationId: string; status: string }> = [];
    Object.assign(baseMetadata, { entryMutations });
    try {
      // Both are cached on the adapter (session pre-warm): no REST call unless they differ.
      await this.exchange.setLeverage(intent.symbol, intent.leverage);
      await this.exchange.ensureMarginType(intent.symbol, 'ISOLATED');
      const filters = await this.exchange.getSymbolFilters(intent.symbol, intent.leverage);
      const sizing = await this.config.sizeEntry(intent, filters);
      const evidence = sizing.contextualEvidence;
      const availableWallet = evidence?.account.availableWallet ?? 0;
      const quantity = sizing.quantity;
      const sizeDenied = (reasonDetail: string | undefined) =>
        denied(intent, 'INVALID_SIZE', {
          ...baseMetadata,
          wallet: availableWallet,
          availableWallet,
          requestedNotional: sizing.notional,
          minNotional: filters.minNotional,
          sizingReason: reasonDetail,
          reasonDetail,
        });
      if (!sizing.valid) return sizeDenied(sizing.reason);
      if (
        !evidence ||
        evidence.schemaVersion !== 1 ||
        evidence.quantity !== quantity ||
        evidence.symbol !== intent.symbol ||
        evidence.side !== intent.side ||
        evidence.policyDigest !== policy.digest
      )
        return sizeDenied('MICRO_CONTEXTUAL_SIZING_SNAPSHOT_REQUIRED');
      if (
        !Number.isFinite(quantity) ||
        quantity <= 0 ||
        !Number.isFinite(sizing.marginRequired) ||
        sizing.marginRequired > availableWallet * intent.positionFraction ||
        roundQuantityDown(quantity, filters) !== quantity
      )
        return sizeDenied(sizing.reason ?? 'MICRO_SIZE_NOT_EXECUTABLE');
      intent = { ...intent, metadata: { ...intent.metadata, contextualSizingEvidence: evidence } };

      // Never absorb a pre-existing (manual or unreconciled) position into this entry.
      const positionBeforeOpen = await this.exchange.readActivePosition(intent.symbol, intent.side);
      if (positionBeforeOpen) return denied(intent, 'POSITION_ALREADY_OPEN', baseMetadata);

      const clientOrderId = marketOpenClientOrderId(intent);
      let order: EntryReceipt;
      try {
        const result = await this.config.entryCoordinator.execute(
          intent,
          quantity,
          clientOrderId,
          (request, beforeSend) =>
            this.exchange.marketOpen(
              request.intent.symbol,
              request.intent.side,
              request.quantity,
              request.clientOrderId,
              beforeSend,
            ),
          () => {
            // Risk evidence is sealed with the exchange clock: age it on that clock.
            const now = this.exchangeNow();
            if (
              !Number.isFinite(evidence.account.observedAtMs) ||
              evidence.account.observedAtMs > now ||
              now - evidence.account.observedAtMs >
                policy.config.exitIntelligenceMaxObservationGapMs
            )
              return false;
            return this.config.isEntryCurrent?.(intent, quantity) !== false;
          },
        );
        entryMutations.push({
          operationId: result.operationId,
          mutationId: result.mutationId,
          status: result.status,
        });
        if (result.status === 'REJECTED')
          throw Object.assign(new Error('ENTRY_MUTATION_REJECTED'), {
            code: result.code,
            transportAttempted: result.transportAttempted === true,
          });
        if (result.status === 'NOT_FILLED') {
          // Terminal RESULT with zero fill, cross-checked flat by the coordinator: no
          // position exists, so this is a deterministic non-entry, not an ambiguity.
          this.ambiguousSymbols.delete(intent.symbol);
          this.config.clearMarketOpenAmbiguity?.(intent.symbol);
          this.logger.info('entry_not_filled', {
            symbol: intent.symbol,
            side: intent.side,
            tradeId: intent.tradeId,
            orderId: result.order.orderId,
            status: result.order.status,
          });
          return failed(intent, 'EXCHANGE_REJECTED', {
            ...baseMetadata,
            clientOrderId,
            orderId: result.order.orderId,
            marketOpenAttempts: 1,
            marketOpenTransportAttempted: true,
            fill: { orderStatus: result.order.status, executedQty: 0 },
            reasonDetail: `MARKET_ORDER_${result.order.status}_UNFILLED`,
            positionStillOpen: false,
          });
        }
        if (result.status === 'BLOCKED' && result.reason === 'ENTRY_IDENTITY_NOT_CURRENT')
          return denied(intent, 'SHARED_SAFETY_DENIED', {
            ...baseMetadata,
            reasonDetail: result.reason,
          });
        if (result.status !== 'CONFIRMED') {
          marketOpenTransportAttempted ||= result.transportAttempted === true;
          return failed(intent, 'MARKET_OPEN_AMBIGUOUS', {
            ...baseMetadata,
            clientOrderId,
            marketOpenAttempts: 1,
            marketOpenTransportAttempted: result.transportAttempted === true,
            reasonDetail: result.reason,
          });
        }
        order = result.order as EntryReceipt;
        marketOpenTransportAttempted = true;
      } catch (error) {
        marketOpenTransportAttempted ||=
          (error as { transportAttempted?: unknown })?.transportAttempted === true;
        Object.assign(baseMetadata, { marketOpenTransportAttempted });
        if (definiteEntryRejectionCode(error) !== undefined) throw error;
        const reconciled = await this.reconcileAmbiguousMarketOpen(intent, clientOrderId);
        if (!reconciled) {
          this.ambiguousSymbols.add(intent.symbol);
          this.config.markMarketOpenAmbiguous?.(intent.symbol, clientOrderId);
          return failed(intent, 'MARKET_OPEN_AMBIGUOUS', {
            ...baseMetadata,
            clientOrderId,
            marketOpenAttempts: 1,
            reasonDetail: 'submission_and_exchange_reconciliation_unresolved',
          });
        }
        this.config.clearMarketOpenAmbiguity?.(intent.symbol);
        order = reconciled;
      }
      Object.assign(baseMetadata, { marketOpenTransportAttempted });

      // RESULT response: what the exchange says it executed.
      const executedQty = finite(order.executedQty) ? order.executedQty : undefined;
      const fill = {
        orderStatus: order.status,
        executedQty,
        avgFillPrice: order.avgPrice > 0 ? order.avgPrice : undefined,
      };
      Object.assign(baseMetadata, { fill });
      // The position exists (unprotected) from here: the unprotected clock starts now.
      const unprotectedSince = this.now();
      this.logger.info('entry_filled', {
        symbol: intent.symbol,
        side: intent.side,
        tradeId: intent.tradeId,
        orderId: order.orderId,
        status: order.status ?? null,
        executedQty: executedQty ?? null,
        avgPrice: fill.avgFillPrice ?? null,
        requestedQty: quantity,
      });
      if (executedQty === 0 && order.status && TERMINAL_UNFILLED.has(order.status)) {
        // The market order expired without a fill; cross-check that no position appeared.
        const position = await this.exchange.readActivePosition(intent.symbol, intent.side);
        if (!position)
          return failed(intent, 'EXCHANGE_REJECTED', {
            ...baseMetadata,
            orderId: order.orderId,
            reasonDetail: `MARKET_ORDER_${order.status}_UNFILLED`,
            positionStillOpen: false,
          });
      }

      opened = true;
      openedQuantity = executedQty || quantity;
      // A FILLED RESULT means the position exists now: check immediately, retry with delays.
      const position = await this.confirmPosition(
        intent.symbol,
        intent.side,
        order.status === 'FILLED' && !!executedQty,
      );
      if (!position) {
        failureStage = 'POSITION_CONFIRMATION';
        const recovery = await this.attemptEmergencyClose(
          intent,
          openedQuantity,
          'BOTH',
          intent.failureCloseReasons?.positionConfirmation ?? 'POSITION_CONFIRMATION_FAILED',
          true,
        );
        return failed(intent, 'POSITION_CONFIRMATION_FAILED', {
          ...baseMetadata,
          failureStage,
          orderId: order.orderId,
          entryPrice: order.avgPrice,
          quantity: recovery.quantity,
          sideMode: recovery.sideMode,
          emergencyCloseError: recovery.emergencyCloseError,
          // The exchange reported a fill: the position exists even if not yet visible.
          positionStillOpen: recovery.positionStillOpen || (executedQty ?? 0) > 0,
          closeAmbiguous: recovery.closeAmbiguous,
        });
      }
      openedSideMode = position.sideMode;
      openedQuantity = position.qtyAbs || openedQuantity;
      if (
        executedQty !== undefined &&
        Math.abs(position.qtyAbs - executedQty) > (filters.stepSize || 0) / 2
      )
        // The position is the source of truth for the stop; the mismatch is audited.
        this.logger.warn('entry_fill_position_mismatch', {
          symbol: intent.symbol,
          side: intent.side,
          orderId: order.orderId,
          executedQty,
          positionQty: position.qtyAbs,
        });

      const entryPrice = position.entryPrice > 0 ? position.entryPrice : order.avgPrice;
      const stopPrice = structuralStopAtTick(intent, filters);
      const stopAuditMetadata = {
        stopSource: 'STRUCTURAL_PRICE',
        requestedStructuralStopPrice: intent.structuralStopPrice,
        effectiveStopPrice: stopPrice,
      };
      if (!isValidStructuralStopGeometry(intent.side, entryPrice, stopPrice)) {
        failureStage = 'PROTECTION';
        const recovery = await this.attemptEmergencyClose(
          intent,
          openedQuantity,
          openedSideMode,
          intent.failureCloseReasons?.protection ?? 'SHARED_EXECUTION_PROTECTION_FAILED',
        );
        return failed(intent, 'BRACKETS_FAILED', {
          ...baseMetadata,
          failureStage,
          orderId: order.orderId,
          entryPrice,
          quantity: recovery.quantity,
          sideMode: recovery.sideMode,
          stopPrice,
          ...stopAuditMetadata,
          stopOk: false,
          reasonDetail: 'invalid_structural_stop_geometry',
          error: 'Error: INVALID_STRUCTURAL_STOP_GEOMETRY',
          emergencyCloseError: recovery.emergencyCloseError,
          positionStillOpen: recovery.positionStillOpen,
          closeAmbiguous: recovery.closeAmbiguous,
        });
      }

      const stopInput = {
        symbol: intent.symbol,
        side: intent.side,
        positionSide: position.sideMode,
        triggerPrice: stopPrice,
        closePosition: true,
        workingType: 'MARK_PRICE' as const,
        parentTradeId: intent.tradeId,
        parentOrderId: order.orderId,
        strategyId: intent.identity.strategyId,
        positionQuantity: position.qtyAbs,
        entryPrice,
      };
      const maxUnprotectedMs = this.maxUnprotectedMs();
      let stopOk = await this.config.stopCoordinator.supervise(stopInput, protectionIdentity, true);
      let late = false;
      if (stopOk) {
        const unprotectedMs = this.now() - unprotectedSince;
        if (unprotectedMs > maxUnprotectedMs) {
          // Confirmed, but only after the limit (slow send/lookup): the policy closes.
          late = true;
          stopOk = false;
          this.logInitialStopLate(stopInput, unprotectedMs, maxUnprotectedMs);
        } else
          this.logger.info('initial_stop_confirmed', {
            symbol: intent.symbol,
            side: intent.side,
            tradeId: intent.tradeId,
            stopPrice,
            unprotectedMs,
          });
      }
      const rejection =
        stopOk || late ? undefined : this.config.stopCoordinator.stopRejection(intent.tradeId);
      if (!stopOk && !rejection && !late)
        stopOk = await this.watchUnprotected(stopInput, protectionIdentity, unprotectedSince);
      if (!stopOk) {
        // Ownership is preserved for the caller, which closes through the durable
        // close coordinator and blocks the symbol (MicroEntryExecutor).
        return failed(intent, 'BRACKETS_FAILED', {
          ...baseMetadata,
          failureStage: 'PROTECTION',
          orderId: order.orderId,
          entryPrice,
          quantity: position.qtyAbs,
          sideMode: position.sideMode,
          stopPrice,
          ...stopAuditMetadata,
          stopOk: false,
          positionStillOpen: true,
          protectionPending: true,
          ...(rejection
            ? { stopRejected: true, stopRejectCode: rejection.code }
            : { unprotectedTimeout: true, unprotectedMs: this.now() - unprotectedSince }),
          reasonDetail: rejection
            ? `INITIAL_STOP_REJECTED_${rejection.code}`
            : (this.config.stopCoordinator.blockedReason() ?? 'INITIAL_STOP_UNCONFIRMED'),
        });
      }

      const openedAt = await this.exchange.getServerTime();
      const marginUsed = position.isolatedMargin ?? (entryPrice * openedQuantity) / intent.leverage;
      const actualPositionFraction =
        availableWallet > 0 ? Math.min(intent.positionFraction, marginUsed / availableWallet) : 0;
      return {
        status: 'OPENED',
        identity: intent.identity,
        tradeId: intent.tradeId,
        symbol: intent.symbol,
        side: intent.side,
        orderId: order.orderId,
        entryPrice,
        quantity: openedQuantity,
        leverage: intent.leverage,
        positionFraction: actualPositionFraction,
        openedAt,
        metadata: {
          ...baseMetadata,
          wallet: availableWallet,
          availableWallet,
          marginUsed,
          stopPrice,
          ...stopAuditMetadata,
          stopOk,
          takeProfitOk: false,
          hasStop: true,
          hasTakeProfit: false,
          bracketsConfirmed: true,
          sideMode: position.sideMode,
          marketOpenAttempts: 1,
          marketOpenTransportAttempted,
          clientOrderId,
        },
      };
    } catch (error) {
      failureStage ??= 'EXCHANGE';
      this.logger.error('order_execution_failed', {
        ...baseMetadata,
        symbol: intent.symbol,
        side: intent.side,
        tradeId: intent.tradeId,
        error: String(error),
      });
      let emergencyCloseError: string | undefined;
      if (opened) {
        try {
          const recovery = await this.attemptEmergencyClose(
            intent,
            openedQuantity,
            openedSideMode,
            intent.failureCloseReasons?.unexpected ?? 'SHARED_EXECUTION_ERROR_CLOSED',
            true,
          );
          opened = recovery.positionStillOpen;
          emergencyCloseError = recovery.emergencyCloseError;
        } catch (closeError) {
          emergencyCloseError = String(closeError);
        }
      }
      return failed(intent, 'EXCHANGE_REJECTED', {
        ...baseMetadata,
        error: String(error),
        marketOpenAttempts: 1,
        marketOpenTransportAttempted,
        failureStage,
        emergencyCloseError,
        closeAmbiguous: emergencyCloseError ? true : undefined,
        positionStillOpen: opened,
        quantity: openedQuantity || undefined,
        sideMode: opened ? openedSideMode : undefined,
      });
    }
  }

  /**
   * Dedicated fast watcher for an initial stop whose placement is ambiguous (lost
   * ACK, not yet visible). Observation only (`allowFresh = false`): it never sends a
   * second stop. Returns true as soon as the stop is confirmed within
   * `maxUnprotectedMs` of `startedAt` (the fill), false once the position has been
   * unprotected that long — including a confirmation whose lookup answered after the
   * limit (deterministic: the limit is not stretched by the latency of the last lookup).
   */
  private async watchUnprotected(
    input: Parameters<OrderExecutionConfig['stopCoordinator']['supervise']>[0],
    samePosition: () => boolean,
    startedAt: number,
  ): Promise<boolean> {
    const interval = this.unprotectedCheckIntervalMs();
    const maxMs = this.maxUnprotectedMs();
    this.logger.warn('initial_stop_unconfirmed_watching', {
      symbol: input.symbol,
      tradeId: input.parentTradeId,
      intervalMs: interval,
      maxUnprotectedMs: maxMs,
    });
    while (this.now() - startedAt < maxMs) {
      await this.sleep(Math.min(interval, Math.max(0, maxMs - (this.now() - startedAt))));
      if (!samePosition()) return false;
      if (await this.config.stopCoordinator.supervise(input, samePosition, false)) {
        const unprotectedMs = this.now() - startedAt;
        if (unprotectedMs > maxMs) {
          this.logInitialStopLate(input, unprotectedMs, maxMs);
          break;
        }
        this.logger.info('initial_stop_confirmed_by_watcher', {
          symbol: input.symbol,
          tradeId: input.parentTradeId,
          unprotectedMs: this.now() - startedAt,
        });
        return true;
      }
      if (this.config.stopCoordinator.stopRejection(input.parentTradeId)) return false;
    }
    this.logger.error('initial_stop_unconfirmed_timeout', {
      symbol: input.symbol,
      tradeId: input.parentTradeId,
      unprotectedMs: this.now() - startedAt,
    });
    return false;
  }

  private unprotectedCheckIntervalMs(): number {
    return Math.max(1, this.config.unprotectedCheckIntervalMs ?? 500);
  }

  private maxUnprotectedMs(): number {
    return Math.max(this.unprotectedCheckIntervalMs(), this.config.maxUnprotectedMs ?? 3_000);
  }

  private logInitialStopLate(
    input: { symbol: string; parentTradeId: string },
    unprotectedMs: number,
    maxUnprotectedMs: number,
  ): void {
    this.logger.error('initial_stop_confirmed_late', {
      symbol: input.symbol,
      tradeId: input.parentTradeId,
      unprotectedMs,
      maxUnprotectedMs,
      policy: 'confirmation after max_unprotected_ms does not count: close and block',
    });
  }

  private async reconcileAmbiguousMarketOpen(
    intent: StrategyExecutionIntent,
    clientOrderId: string,
  ): Promise<EntryReceipt | null> {
    for (const delay of this.config.marketOpenAmbiguityDelaysMs ?? [150, 300, 600, 1000]) {
      await this.sleep(delay);
      try {
        const order = await this.exchange.readMarketOpenByClientOrderId(
          intent.symbol,
          clientOrderId,
        );
        if (order) return order;
      } catch {
        // A lookup error, including Binance -2013, is still ambiguous here.
      }
    }
    if (this.exchange.readMarketOpenEvidence) {
      try {
        const order = await this.exchange.readMarketOpenEvidence(
          intent.symbol,
          clientOrderId,
          intent.requestedAt,
        );
        if (order) return order;
      } catch {
        // Still ambiguous.
      }
    }
    // A same-side fill or position is not attributable to this request without an
    // exchange order/client-order linkage. Keep the submission ambiguous instead.
    return null;
  }

  private async confirmPosition(
    symbol: string,
    side: 'LONG' | 'SHORT',
    filled: boolean,
  ): Promise<PositionInfo | null> {
    const attempts = Math.max(1, this.config.confirmationAttempts);
    const delays = this.config.confirmationDelaysMs;
    for (let index = 0; index < attempts; index += 1) {
      const delay = filled && index === 0 ? 0 : (delays[index] ?? delays[delays.length - 1] ?? 300);
      if (delay > 0) await this.sleep(delay);
      const position = await this.exchange.readActivePosition(symbol, side);
      if (position) return position;
    }
    return null;
  }

  private async attemptEmergencyClose(
    intent: StrategyExecutionIntent,
    quantity: number,
    sideMode: PositionInfo['sideMode'],
    reason: string,
    reconcilePosition = false,
  ): Promise<{
    quantity: number;
    sideMode: PositionInfo['sideMode'];
    emergencyCloseError?: string;
    positionStillOpen: boolean;
    closeAmbiguous?: boolean;
  }> {
    let closeQuantity = quantity;
    let closeSideMode = sideMode;
    let positionObserved = true;
    try {
      // Never trust the pre-failure quantity: the open may have partially filled.
      const position = await this.exchange.readActivePosition(intent.symbol, intent.side);
      if (position) {
        closeQuantity = position.qtyAbs;
        closeSideMode = position.sideMode;
      } else positionObserved = false;
    } catch (error) {
      this.logger.warn('order_execution_emergency_close_reconciliation_failed', {
        symbol: intent.symbol,
        side: intent.side,
        tradeId: intent.tradeId,
        error: String(error),
      });
    }
    if (reconcilePosition && !positionObserved)
      return {
        quantity: closeQuantity,
        sideMode: closeSideMode,
        emergencyCloseError: 'submitted entry position could not be reconciled',
        positionStillOpen: true,
        closeAmbiguous: true,
      };
    try {
      if (positionObserved || !reconcilePosition)
        await this.exchange.closeSideMarketSafe(
          intent.symbol,
          intent.side,
          closeQuantity,
          closeSideMode,
          reason,
        );
      // A successful close request is not proof of a flat account.
      const remaining =
        positionObserved || !reconcilePosition
          ? await this.exchange.readActivePosition(intent.symbol, intent.side)
          : null;
      if (remaining)
        return {
          quantity: closeQuantity,
          sideMode: closeSideMode,
          positionStillOpen: true,
          closeAmbiguous: false,
          emergencyCloseError: 'protected close did not flatten position',
        };
      try {
        const orphans = await this.exchange.listCloseOrdersForSide(intent.symbol, intent.side);
        for (const orphan of orphans)
          if (orphan.owner === 'BOT')
            await this.exchange.cancelOrderById(intent.symbol, orphan.orderId);
        const survivors = await this.exchange.listCloseOrdersForSide(intent.symbol, intent.side);
        if (survivors.some((survivor) => survivor.owner === 'BOT'))
          throw new Error('BOT_CLOSE_ORDERS_REMAIN_AFTER_EMERGENCY_CLOSE');
      } catch (cleanupError) {
        return {
          quantity: closeQuantity,
          sideMode: closeSideMode,
          positionStillOpen: false,
          emergencyCloseError: String(cleanupError),
        };
      }
      return { quantity: closeQuantity, sideMode: closeSideMode, positionStillOpen: false };
    } catch (error) {
      this.logger.error('order_execution_emergency_close_failed', {
        symbol: intent.symbol,
        side: intent.side,
        tradeId: intent.tradeId,
        error: String(error),
      });
      return {
        quantity: closeQuantity,
        sideMode: closeSideMode,
        emergencyCloseError: String(error),
        positionStillOpen: true,
        closeAmbiguous: true,
      };
    }
  }
}

/** Micro intents carry exactly one structural stop and no take-profit. */
function invalidIntent(
  intent: StrategyExecutionIntent,
): { reason: 'INVALID_LEVERAGE' | 'INVALID_SIZE'; metadata: Record<string, unknown> } | undefined {
  if (!Number.isFinite(intent.leverage) || intent.leverage <= 0)
    return { reason: 'INVALID_LEVERAGE', metadata: {} };
  if (
    !Number.isFinite(intent.positionFraction) ||
    intent.positionFraction <= 0 ||
    intent.positionFraction > 1
  )
    return { reason: 'INVALID_SIZE', metadata: {} };
  if (intent.stopRoe !== undefined || intent.takeProfitRoe !== undefined)
    return { reason: 'INVALID_SIZE', metadata: { reasonDetail: 'unsupported_roe_protection' } };
  if (intent.protection.requireTakeProfit)
    return { reason: 'INVALID_SIZE', metadata: { reasonDetail: 'unsupported_take_profit' } };
  if (intent.structuralStopPrice === undefined)
    return { reason: 'INVALID_SIZE', metadata: { reasonDetail: 'missing_stop_specification' } };
  if (!Number.isFinite(intent.structuralStopPrice) || Number(intent.structuralStopPrice) <= 0)
    return { reason: 'INVALID_SIZE', metadata: { reasonDetail: 'invalid_structural_stop_price' } };
  return undefined;
}

/** Structural stop moved onto the tick grid away from the entry (never tighter than requested). */
function structuralStopAtTick(intent: StrategyExecutionIntent, filters: SymbolFilters): number {
  const raw = Number(intent.structuralStopPrice);
  if (!Number.isFinite(filters.tickSize) || filters.tickSize <= 0) return raw;
  return roundToStep(raw, filters.tickSize, intent.side === 'LONG' ? 'ceil' : 'floor');
}

function isValidStructuralStopGeometry(
  side: 'LONG' | 'SHORT',
  entryPrice: number,
  stopPrice: number,
): boolean {
  if (!finite(entryPrice) || entryPrice <= 0 || !finite(stopPrice) || stopPrice <= 0) return false;
  return side === 'LONG' ? stopPrice < entryPrice : stopPrice > entryPrice;
}

function denied(
  intent: StrategyExecutionIntent,
  reason: Extract<StrategyExecutionResult, { status: 'DENIED' }>['reason'],
  metadata: Record<string, unknown>,
): StrategyExecutionResult {
  return {
    status: 'DENIED',
    identity: intent.identity,
    tradeId: intent.tradeId,
    symbol: intent.symbol,
    reason,
    metadata,
  };
}

function failed(
  intent: StrategyExecutionIntent,
  reason: Extract<StrategyExecutionResult, { status: 'FAILED' }>['reason'],
  metadata: Record<string, unknown>,
): StrategyExecutionResult {
  return {
    status: 'FAILED',
    identity: intent.identity,
    tradeId: intent.tradeId,
    symbol: intent.symbol,
    reason,
    metadata,
  };
}

export function marketOpenClientOrderId(intent: StrategyExecutionIntent, attempt = 0): string {
  const executionIntent = [
    intent.identity.strategyId,
    intent.identity.strategyVersion,
    intent.identity.strategyHash ?? '',
    intent.identity.configHash ?? '',
    intent.identity.codeCommitSha,
    intent.signalId ?? '',
    intent.tradeId,
    intent.symbol,
    intent.side,
    intent.requestedAt,
  ].join('|');
  // Binance accepts client order IDs up to 36 characters; retain a fixed prefix for auditability.
  const digest = createHash('sha256').update(executionIntent).digest('hex');
  if (attempt === 0) return `se_${digest.slice(0, 33)}`;
  return `se_${digest.slice(0, 28)}_${attempt}`;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
