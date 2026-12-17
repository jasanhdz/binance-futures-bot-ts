import { isMicroBurstStrategy } from '../strategies/MicroBurstLegacy';
import { sameEntryPrice } from '../shared/entryPrice';
import { type BotState, type Side } from '../shared/types';
import {
  type PositionInfo,
  type SymbolFilters,
  type TradingExchangePort,
} from '../exchange/Exchange';
import { type Logger } from '../observability/Logger';
import { type ProtectionConfig } from './ProtectionConfig';
import { type StateStore } from '../persistence/StateStore';
import type { DurableStopCoordinator } from '../execution/DurableStopCoordinator';
import { isDeepStrictEqual } from 'node:util';
import {
  type LifecycleTradeEventInput,
  type SafeStopMoveInput,
  type SafeStopMoveResult,
} from './StrategyPositionLifecycleCore';

type SafeStopMoveSkipReason =
  | 'immediate_trigger_risk'
  | 'stop_not_improved'
  | 'missing_position'
  | 'missing_entry'
  | 'missing_leverage'
  | 'missing_quantity'
  | 'exchange_error';

export type MicroProtectionStatus =
  | 'PROTECTED'
  | 'UNKNOWN'
  | 'MISSING'
  | 'CONFIRMATION_PENDING'
  | 'RECOVERY_REQUIRED';

export interface MicroProtectionResult {
  status: MicroProtectionStatus;
  reason?: string;
  stopPrice?: number;
}

export interface PositionProtectionServiceDeps {
  stopCoordinator?: DurableStopCoordinator;
  closeCoordinator?: import('../execution/DurableCloseCoordinator').DurableCloseCoordinator;
  exchange: TradingExchangePort;
  logger: Logger;
  getProtectionConfig(symbol: string): ProtectionConfig | undefined;
  getImmediateTriggerBufferPct(): number;
  logTradeEvent(symbol: string, event: string, input?: LifecycleTradeEventInput): Promise<void>;
  microStopConfirmationAttempts?: number;
  microStopConfirmationDelaysMs?: readonly number[];
  microStopRecoveryTimeoutMs?: number;
  now?: () => number;
  wait?: (delayMs: number) => Promise<void>;
}

export class PositionProtectionService {
  private readonly microSupervisionInFlight = new Set<string>();
  constructor(private readonly deps: PositionProtectionServiceDeps) {}

  /** Micro owns its exit policy: restore only a full-position stop, never a TP/trailing. */
  async ensureMicroStop(symbol: string, state: BotState): Promise<void> {
    const result = await this.superviseMicroStop(symbol, state);
    if (result.status !== 'PROTECTED' && result.status !== 'MISSING') {
      throw new Error(result.reason ?? `MICRO_STOP_${result.status}`);
    }
  }

  async superviseMicroStop(
    symbol: string,
    state: BotState,
    store?: StateStore,
  ): Promise<MicroProtectionResult> {
    if (this.microSupervisionInFlight.has(symbol)) {
      return { status: 'UNKNOWN', reason: 'MICRO_STOP_SUPERVISION_IN_FLIGHT' };
    }
    this.microSupervisionInFlight.add(symbol);
    try {
      const pending = store?.get().microBurstStopMove;
      if (pending && store && this.deps.stopCoordinator) {
        await this.deps.stopCoordinator.tighten(
          symbol,
          store,
          pending.triggerPrice,
          pending.policyDigest,
        );
      }
      return await this.superviseMicroStopOnce(symbol, { ...(store?.get() ?? state) }, store);
    } finally {
      this.microSupervisionInFlight.delete(symbol);
    }
  }

  private async superviseMicroStopOnce(
    symbol: string,
    state: BotState,
    store?: StateStore,
  ): Promise<MicroProtectionResult> {
    const side = state.lastSide;
    if (!side) return { status: 'RECOVERY_REQUIRED', reason: 'MICRO_STOP_SIDE_UNKNOWN' };
    const samePosition = () => {
      const current = store?.get() ?? state;
      return (
        current.lastTradeId === state.lastTradeId &&
        current.lastSide === side &&
        current.mode === state.mode &&
        current.lastStrategy === state.lastStrategy &&
        current.positionOwner === state.positionOwner &&
        current.lastOrderId === state.lastOrderId &&
        current.lastEntryQty === state.lastEntryQty &&
        current.lastEntryPrice === state.lastEntryPrice &&
        current.lastStopPrice === state.lastStopPrice &&
        current.microBurstStructuralStopPrice === state.microBurstStructuralStopPrice &&
        current.lastEntryAt === state.lastEntryAt &&
        current.recoveredEntryMutationId === state.recoveredEntryMutationId &&
        current.ownershipStatus === state.ownershipStatus &&
        current.microBurstActiveStopKey === state.microBurstActiveStopKey &&
        isDeepStrictEqual(current.microBurstStopMove, state.microBurstStopMove) &&
        (!this.deps.stopCoordinator ||
          (current.microStopSubmission?.attemptedAt === state.microStopSubmission?.attemptedAt &&
            current.microStopSubmission?.tradeId === state.microStopSubmission?.tradeId &&
            current.microStopSubmission?.stopPrice === state.microStopSubmission?.stopPrice))
      );
    };
    const exchange = this.deps.exchange;
    let position: PositionInfo | null;
    try {
      position = await exchange.readActivePosition(symbol, side);
    } catch (error) {
      return { status: 'UNKNOWN', reason: `POSITION_READ_FAILED:${String(error)}` };
    }
    if (position === null) return { status: 'MISSING' };
    if (
      !position ||
      !Number.isFinite(position.qtyAbs) ||
      position.qtyAbs <= 0 ||
      !['BOTH', side].includes(position.sideMode)
    ) {
      return { status: 'UNKNOWN', reason: 'MICRO_POSITION_INVALID' };
    }
    if (
      state.recoveredEntryMutationId &&
      (position.qtyAbs !== state.lastEntryQty ||
        !sameEntryPrice(position.entryPrice, state.lastEntryPrice))
    ) {
      return { status: 'UNKNOWN', reason: 'MICRO_RECOVERED_POSITION_CHANGED' };
    }
    if (this.deps.stopCoordinator) {
      if (
        !store?.flush ||
        !state.lastTradeId ||
        !state.lastOrderId ||
        !state.lastStrategy ||
        state.positionOwner !== 'BOT' ||
        state.mode === 'IDLE' ||
        position.qtyAbs !== state.lastEntryQty ||
        !sameEntryPrice(position.entryPrice, state.lastEntryPrice) ||
        !samePosition()
      ) {
        return { status: 'UNKNOWN', reason: 'MICRO_STOP_DURABLE_IDENTITY_REQUIRED' };
      }
      try {
        const activeStopKey = state.microBurstStopMove?.key ?? state.microBurstActiveStopKey;
        const prices = [
          state.microBurstStopMove?.triggerPrice,
          state.lastStopPrice,
          state.microBurstStructuralStopPrice,
        ].filter(
          (price): price is number =>
            typeof price === 'number' && Number.isFinite(price) && price > 0,
        );
        if (!prices.length)
          return { status: 'RECOVERY_REQUIRED', reason: 'MICRO_STOP_PRICE_UNKNOWN' };
        const filters = await exchange.getSymbolFilters(symbol, position.leverage);
        const stopPrice = this.roundStopPriceForSide(
          side,
          side === 'LONG' ? Math.max(...prices) : Math.min(...prices),
          filters,
        );
        const mark = await exchange.getMarkPrice(symbol);
        const safeToSend = !this.wouldStopTriggerImmediately(
          side,
          stopPrice,
          mark,
          this.deps.getImmediateTriggerBufferPct(),
        );
        if (!samePosition())
          return { status: 'UNKNOWN', reason: 'MICRO_STOP_IDENTITY_OR_ATTEMPT_CHANGED' };
        store.set({ microProtectionBlocked: true });
        await store.flush();
        if (!samePosition())
          return { status: 'UNKNOWN', reason: 'MICRO_STOP_IDENTITY_OR_ATTEMPT_CHANGED' };
        const request = {
          symbol,
          side,
          positionSide: position.sideMode,
          triggerPrice: stopPrice,
          ...(activeStopKey
            ? { closePosition: false, quantity: position.qtyAbs, reduceOnly: true as const }
            : { closePosition: true }),
          workingType: 'MARK_PRICE' as const,
          parentTradeId: state.lastTradeId,
          parentOrderId: state.lastOrderId,
          strategyId: state.lastStrategy,
          positionQuantity: position.qtyAbs,
          // Canonical persisted price (the read may round it differently, F7).
          entryPrice: state.lastEntryPrice!,
          ...(activeStopKey ? { replacementKey: activeStopKey } : {}),
        };
        const protectedNow = await this.deps.stopCoordinator.supervise(
          request,
          samePosition,
          safeToSend && !state.microStopSubmission && !state.microStopUncertainty,
        );
        if (!samePosition())
          return { status: 'UNKNOWN', reason: 'MICRO_STOP_IDENTITY_OR_ATTEMPT_CHANGED' };
        const uncertainty = state.microStopUncertainty && { ...state.microStopUncertainty };
        const ownsUncertainty = () =>
          samePosition() && isDeepStrictEqual(store.get().microStopUncertainty, uncertainty);
        if (protectedNow && uncertainty) {
          if (!ownsUncertainty())
            return { status: 'UNKNOWN', reason: 'MICRO_STOP_UNCERTAINTY_CHANGED' };
          store.set({ microStopUncertainty: undefined });
          await store.flush();
          if (!samePosition() || store.get().microStopUncertainty !== undefined)
            return { status: 'UNKNOWN', reason: 'MICRO_STOP_UNCERTAINTY_CHANGED' };
          this.deps.logger.info('micro_stop_uncertainty_resolved', {
            symbol,
            ...uncertainty,
            evidence: 'CURRENT_STOP_CONFIRMED',
          });
        }
        if (!protectedNow && activeStopKey && samePosition()) {
          // Two successful inventory reads plus a fresh unchanged position distinguish
          // missing protection from an unknown query. Only the former permits durable close.
          for (let observation = 0; observation < 2; observation++) {
            const orders = await exchange.listCloseOrdersForSide(symbol, side);
            if (
              orders.some(
                (order) =>
                  order.type === 'STOP_MARKET' &&
                  order.owner === 'BOT' &&
                  order.side === (side === 'LONG' ? 'SELL' : 'BUY') &&
                  order.positionSide === position.sideMode &&
                  Number.isFinite(order.stopPrice) &&
                  (side === 'LONG'
                    ? order.stopPrice >= state.lastStopPrice!
                    : order.stopPrice <= state.lastStopPrice!) &&
                  (order.closePosition === true ||
                    (order.reduceOnly === true && Number(order.quantity) === position.qtyAbs)),
              )
            )
              return {
                status: 'UNKNOWN',
                reason: 'MICRO_REPLACEMENT_UNCONFIRMED_OLD_COVERAGE_RETAINED',
              };
            const fresh = await exchange.readFreshActivePosition?.(symbol, side);
            if (
              !fresh ||
              fresh.sideMode !== position.sideMode ||
              fresh.qtyAbs !== position.qtyAbs ||
              !sameEntryPrice(fresh.entryPrice, position.entryPrice) ||
              !samePosition()
            )
              return {
                status: 'UNKNOWN',
                reason: 'MICRO_REPLACEMENT_RECOVERY_POSITION_UNVERIFIED',
              };
          }
          return { status: 'RECOVERY_REQUIRED', reason: 'MICRO_REPLACEMENT_COVERAGE_MISSING' };
        }
        if (!protectedNow && !activeStopKey) {
          const evidence = await this.deps.stopCoordinator.recoveryEvidence(request);
          if (!evidence || !ownsUncertainty())
            return { status: 'UNKNOWN', reason: 'MICRO_STOP_RECOVERY_IDENTITY_UNVERIFIED' };
          const now = this.deps.now?.() ?? Date.now();
          const timeout = this.deps.microStopRecoveryTimeoutMs ?? 30_000;
          const pending = uncertainty ?? {
            tradeId: state.lastTradeId,
            entryOrderId: state.lastOrderId,
            clientOrderId: evidence.clientOrderId,
            startedAt: now,
            deadlineAt: now + timeout,
            recoveryRequested: false,
          };
          if (
            pending.tradeId !== state.lastTradeId ||
            pending.entryOrderId !== state.lastOrderId ||
            pending.clientOrderId !== evidence.clientOrderId ||
            !Number.isSafeInteger(now) ||
            !Number.isSafeInteger(pending.startedAt) ||
            pending.startedAt < 0 ||
            pending.startedAt > now ||
            !Number.isSafeInteger(pending.deadlineAt) ||
            pending.deadlineAt <= pending.startedAt ||
            typeof pending.recoveryRequested !== 'boolean'
          )
            return { status: 'UNKNOWN', reason: 'MICRO_STOP_UNCERTAINTY_INVALID' };
          // Flush even an existing deadline: a previous failed flush is not durable evidence.
          store.set({ microStopUncertainty: pending });
          await store.flush();
          const samePending = () =>
            samePosition() && isDeepStrictEqual(store.get().microStopUncertainty, pending);
          if (!samePending())
            return { status: 'UNKNOWN', reason: 'MICRO_STOP_UNCERTAINTY_CHANGED' };
          if (!uncertainty)
            this.deps.logger.warn('micro_stop_uncertainty_started', {
              symbol,
              ...pending,
              evidence: evidence.event,
            });
          if (now >= pending.deadlineAt && this.deps.closeCoordinator) {
            const fresh = await exchange.readFreshActivePosition?.(symbol, side);
            if (
              !fresh ||
              fresh.sideMode !== position.sideMode ||
              fresh.qtyAbs !== position.qtyAbs ||
              !sameEntryPrice(fresh.entryPrice, position.entryPrice) ||
              !samePending()
            )
              return { status: 'UNKNOWN', reason: 'MICRO_STOP_RECOVERY_POSITION_UNVERIFIED' };
            if (!pending.recoveryRequested) {
              const escalated = { ...pending, recoveryRequested: true };
              store.set({ microStopUncertainty: escalated });
              await store.flush();
              if (
                !samePosition() ||
                !isDeepStrictEqual(store.get().microStopUncertainty, escalated)
              )
                return { status: 'UNKNOWN', reason: 'MICRO_STOP_UNCERTAINTY_CHANGED' };
              this.deps.logger.warn('micro_stop_uncertainty_expired', {
                symbol,
                ...escalated,
                evidence: evidence.event,
                positionEvidence: 'FRESH_MATCHING_POSITION',
              });
            }
            return {
              status: 'RECOVERY_REQUIRED',
              reason: 'MICRO_STOP_DURABLE_UNCERTAINTY_TIMEOUT',
            };
          }
        }
        return protectedNow && samePosition()
          ? { status: 'PROTECTED', stopPrice }
          : {
              status: 'UNKNOWN',
              reason: this.deps.stopCoordinator.blockedReason() ?? 'MICRO_STOP_MUTATION_PENDING',
            };
      } catch (error) {
        return { status: 'UNKNOWN', reason: `MICRO_STOP_DURABLE_FAILED:${String(error)}` };
      }
    }
    const coversPosition = (
      order: Awaited<ReturnType<TradingExchangePort['listCloseOrdersForSide']>>[number],
    ) =>
      (order.type === 'STOP_MARKET' || order.type === 'STOP') &&
      Number.isFinite(order.stopPrice) &&
      order.stopPrice > 0 &&
      (!order.positionSide || order.positionSide === 'BOTH' || order.positionSide === side) &&
      (!order.side || order.side === (side === 'LONG' ? 'SELL' : 'BUY')) &&
      order.owner !== 'UNKNOWN' &&
      (!state.recoveredEntryMutationId ||
        (order.owner === 'BOT' &&
          order.positionSide === position.sideMode &&
          order.side === (side === 'LONG' ? 'SELL' : 'BUY'))) &&
      (order.closePosition === true ||
        (order.reduceOnly === true && Number(order.quantity) >= position.qtyAbs));
    let confirmationReadUnknown = false;
    const hasConfirmedStop = async (): Promise<boolean> => {
      const attempts = Math.max(1, this.deps.microStopConfirmationAttempts ?? 3);
      const delays = this.deps.microStopConfirmationDelaysMs ?? [250, 500];
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          if ((await exchange.listCloseOrdersForSide(symbol, side)).some(coversPosition))
            return true;
        } catch {
          // Retry observation, never submission. Only positive stop evidence
          // can resolve uncertainty during this confirmation window.
          confirmationReadUnknown = true;
        }
        if (attempt < attempts - 1) {
          const delay = delays[Math.min(attempt, delays.length - 1)] ?? 0;
          await (this.deps.wait?.(Math.max(0, delay)) ??
            new Promise((resolve) => setTimeout(resolve, delay)));
        }
      }
      return false;
    };
    if (await hasConfirmedStop())
      return samePosition()
        ? { status: 'PROTECTED' }
        : { status: 'UNKNOWN', reason: 'MICRO_STOP_IDENTITY_OR_ATTEMPT_CHANGED' };
    if (confirmationReadUnknown) {
      return { status: 'UNKNOWN', reason: 'CLOSE_ORDER_READ_FAILED' };
    }
    if (state.microStopSubmission) {
      // A prior request may have reached the exchange even if its response was
      // lost. Empty listings do not authorize another submission. Reconcile or
      // recover explicitly; do not reset this latch on each supervision tick.
      const elapsed = (this.deps.now?.() ?? Date.now()) - state.microStopSubmission.attemptedAt;
      const timeout = this.deps.microStopRecoveryTimeoutMs ?? 30_000;
      if (
        !Number.isFinite(elapsed) ||
        elapsed < 0 ||
        !Number.isFinite(timeout) ||
        timeout <= 0 ||
        state.microStopSubmission.tradeId !== state.lastTradeId
      ) {
        return { status: 'UNKNOWN', reason: 'MICRO_STOP_SUBMISSION_CONTEXT_INVALID' };
      }
      return {
        status: elapsed >= timeout ? 'RECOVERY_REQUIRED' : 'CONFIRMATION_PENDING',
        reason: 'MICRO_STOP_PREVIOUS_SUBMISSION_NOT_CONFIRMED',
        stopPrice: state.microStopSubmission.stopPrice,
      };
    }
    const remembered = [state.lastStopPrice, state.microBurstStructuralStopPrice].filter(
      (price): price is number => typeof price === 'number' && Number.isFinite(price) && price > 0,
    );
    if (!remembered.length)
      return { status: 'RECOVERY_REQUIRED', reason: 'MICRO_STOP_PRICE_UNKNOWN' };
    const stopPrice = side === 'LONG' ? Math.max(...remembered) : Math.min(...remembered);
    let markPrice: number;
    try {
      markPrice = await exchange.getMarkPrice(symbol);
    } catch (error) {
      return { status: 'UNKNOWN', reason: `MARK_PRICE_READ_FAILED:${String(error)}` };
    }
    if (
      this.wouldStopTriggerImmediately(
        side,
        stopPrice,
        markPrice,
        this.deps.getImmediateTriggerBufferPct(),
      )
    ) {
      return { status: 'RECOVERY_REQUIRED', reason: 'MICRO_STOP_IMMEDIATE_TRIGGER_RISK' };
    }
    let filters: SymbolFilters;
    try {
      filters = await exchange.getSymbolFilters(symbol, position.leverage);
    } catch (error) {
      return { status: 'UNKNOWN', reason: `FILTER_READ_FAILED:${String(error)}` };
    }
    const effectiveStopPrice = this.roundStopPriceForSide(side, stopPrice, filters);
    if (
      this.wouldStopTriggerImmediately(
        side,
        effectiveStopPrice,
        markPrice,
        this.deps.getImmediateTriggerBufferPct(),
      )
    ) {
      return { status: 'RECOVERY_REQUIRED', reason: 'MICRO_STOP_INVALID_AFTER_ROUNDING' };
    }
    let placed: boolean;
    if (store) {
      try {
        if (!samePosition() || store.get().microStopSubmission !== undefined) {
          return { status: 'UNKNOWN', reason: 'MICRO_STOP_IDENTITY_OR_ATTEMPT_CHANGED' };
        }
        if (!store.flush) throw new Error('MICRO_STOP_DURABLE_STORE_REQUIRED');
        const attemptedAt = this.deps.now?.() ?? Date.now();
        store.set({
          microProtectionBlocked: true,
          microStopSubmission: {
            attemptedAt,
            stopPrice: effectiveStopPrice,
            tradeId: state.lastTradeId,
          },
        });
        await store.flush();
        const saved = store.get().microStopSubmission;
        if (
          !samePosition() ||
          !saved ||
          saved.tradeId !== state.lastTradeId ||
          saved.attemptedAt !== attemptedAt ||
          saved.stopPrice !== effectiveStopPrice
        ) {
          return { status: 'UNKNOWN', reason: 'MICRO_STOP_IDENTITY_OR_ATTEMPT_CHANGED' };
        }
      } catch (error) {
        return { status: 'UNKNOWN', reason: `MICRO_STOP_PERSIST_FAILED:${String(error)}` };
      }
    }
    try {
      placed = await exchange.placeStopClose(symbol, side, effectiveStopPrice);
    } catch (error) {
      return {
        status: 'UNKNOWN',
        reason: `MICRO_STOP_PLACEMENT_AMBIGUOUS:${String(error)}`,
      };
    }
    if (!placed) return { status: 'RECOVERY_REQUIRED', reason: 'MICRO_STOP_REJECTED' };
    if (!(await hasConfirmedStop())) {
      if (confirmationReadUnknown) {
        return {
          status: 'UNKNOWN',
          reason: 'CLOSE_ORDER_READ_FAILED',
          stopPrice: effectiveStopPrice,
        };
      }
      return { status: 'CONFIRMATION_PENDING', stopPrice: effectiveStopPrice };
    }
    this.deps.logger.info('micro_stop_restored', {
      symbol,
      side,
      requestedStopPrice: stopPrice,
      effectiveStopPrice,
      tradeId: state.lastTradeId,
    });
    return samePosition()
      ? { status: 'PROTECTED', stopPrice: effectiveStopPrice }
      : { status: 'UNKNOWN', reason: 'MICRO_STOP_IDENTITY_OR_ATTEMPT_CHANGED' };
  }

  /** Shared by operational close and missing-position recovery; never settles accounting. */
  async cleanupMicroCloseOrders(
    symbol: string,
    store: StateStore,
    expected: BotState,
  ): Promise<boolean> {
    const state = { ...expected };
    const side = state.lastSide;
    if (!side) return false;
    const coordinator = this.deps.stopCoordinator;
    const samePosition = () => {
      const current = store.get();
      return (
        current.positionOwner === 'BOT' &&
        state.positionOwner === 'BOT' &&
        current.lastTradeId === state.lastTradeId &&
        current.lastOrderId === state.lastOrderId &&
        current.lastSide === side &&
        current.lastStrategy === state.lastStrategy &&
        current.mode === state.mode &&
        current.lastEntryAt === state.lastEntryAt
      );
    };
    if (coordinator) {
      if (
        !samePosition() ||
        !state.lastTradeId ||
        !state.lastOrderId ||
        !isMicroBurstStrategy(state.lastStrategy) ||
        !store.flush ||
        !this.deps.exchange.readFreshActivePosition
      )
        return false;
      store.set({ microProtectionBlocked: true });
      await store.flush();
      if (!samePosition()) return false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt)
          await (this.deps.wait?.(300) ?? new Promise((resolve) => setTimeout(resolve, 300)));
        if (
          (await this.deps.exchange.readFreshActivePosition(symbol, side)) !== null ||
          !samePosition()
        )
          return false;
      }
    }
    const orders = await this.deps.exchange.listCloseOrdersForSide(symbol, side);
    for (const order of orders) {
      if (order.owner !== 'BOT') continue;
      if (coordinator) {
        if (
          !samePosition() ||
          order.side !== (side === 'LONG' ? 'SELL' : 'BUY') ||
          !order.positionSide ||
          !['BOTH', side].includes(order.positionSide) ||
          !(order.closePosition || order.reduceOnly)
        )
          return false;
        if (
          !(await coordinator.cancelProtection(
            {
              symbol,
              side,
              orderId: order.orderId,
              type: order.type,
              positionSide: order.positionSide,
              stopPrice: order.stopPrice,
              parentTradeId: state.lastTradeId!,
              parentOrderId: state.lastOrderId!,
              strategyId: state.lastStrategy!,
            },
            samePosition,
          ))
        )
          return false;
      } else {
        await this.deps.exchange.cancelOrderById(symbol, order.orderId);
      }
    }
    const surviving = await this.deps.exchange.listCloseOrdersForSide(symbol, side);
    if (surviving.some((order) => order.owner === 'BOT'))
      throw new Error('MICRO_BOT_CLOSE_ORDERS_REMAIN');
    if (coordinator) {
      if (
        (await this.deps.exchange.readFreshActivePosition!(symbol, side)) !== null ||
        !samePosition()
      )
        return false;
      // List absence cannot hide a pending mutation from an earlier tick/restart.
      if (coordinator.cancelBlockedReason()) return false;
    }
    return true;
  }

  /** No market context or guessed PnL: close state and accounting are independent. */
  async reconcileMissingMicroPosition(symbol: string, store: StateStore): Promise<boolean> {
    const state = { ...store.get() };
    if (this.deps.closeCoordinator?.blocksPosition(symbol, state.lastTradeId)) return false;
    const side = state.lastSide;
    if (!side) return false;
    // Two independent flat observations, not an interpretation of a read error.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await (this.deps.wait?.(300) ?? new Promise((resolve) => setTimeout(resolve, 300)));
      }
      if ((await this.deps.exchange.readActivePosition(symbol, side)) !== null) return false;
    }
    if (!(await this.cleanupMicroCloseOrders(symbol, store, state))) return false;
    if (this.deps.closeCoordinator?.blocksPosition(symbol, state.lastTradeId)) return false;
    // Detect a reopened position before changing local lifecycle state.
    if ((await this.deps.exchange.readActivePosition(symbol, side)) !== null) return false;
    if (
      this.deps.stopCoordinator &&
      (store.get().lastTradeId !== state.lastTradeId ||
        store.get().lastOrderId !== state.lastOrderId ||
        store.get().positionOwner !== 'BOT' ||
        store.get().lastSide !== state.lastSide ||
        store.get().lastStrategy !== state.lastStrategy ||
        store.get().mode !== state.mode ||
        store.get().lastEntryAt !== state.lastEntryAt)
    )
      return false;
    if (!store.flush) throw new Error('MICRO_CLOSE_DURABLE_STORE_REQUIRED');
    if (this.deps.closeCoordinator?.blocksPosition(symbol, state.lastTradeId)) return false;
    return this.persistMicroOperationalClose(store, state, {
      lastExitAt:
        state.mode === 'IDLE' && state.lastExitAt !== undefined
          ? state.lastExitAt
          : (this.deps.now?.() ?? Date.now()),
      lastExitReason: 'MICRO_FLAT_ACCOUNTING_PENDING',
      microBurstPnlUnverified: true,
      microBurstPnlUnverifiedAt: state.microBurstPnlUnverifiedAt ?? this.deps.now?.() ?? Date.now(),
    });
  }

  /** Called only after flat/cleanup checks. Preserve newer state on failed persistence. */
  async persistMicroOperationalClose(
    store: StateStore,
    expected: BotState,
    close: Pick<
      BotState,
      'lastExitAt' | 'lastExitReason' | 'microBurstPnlUnverified' | 'microBurstPnlUnverifiedAt'
    >,
  ): Promise<boolean> {
    const identity = { ...expected };
    const sameIdentity = (mode = identity.mode) => {
      const current = store.get();
      return (
        current.lastTradeId === identity.lastTradeId &&
        current.lastOrderId === identity.lastOrderId &&
        current.lastSide === identity.lastSide &&
        current.lastStrategy === identity.lastStrategy &&
        current.positionOwner === identity.positionOwner &&
        current.lastEntryAt === identity.lastEntryAt &&
        current.lastEntryQty === identity.lastEntryQty &&
        current.lastEntryPrice === identity.lastEntryPrice &&
        current.ownershipStatus === identity.ownershipStatus &&
        current.mode === mode
      );
    };
    if (this.deps.stopCoordinator && (!store.flush || !sameIdentity())) return false;
    const previous = { ...store.get() };
    const patch: Partial<BotState> = {
      ...close,
      mode: 'IDLE',
      bracketsAttached: false,
      microProtectionBlocked: false,
      microStopSubmission: undefined,
      microStopUncertainty: undefined,
      microBurstStopMove: undefined,
      microBurstActiveStopKey: undefined,
      microBurstExitState: undefined,
      // Cancellation/flat evidence cannot clear an earlier accounting quarantine.
      microBurstPnlUnverified:
        previous.microBurstPnlUnverified === true || close.microBurstPnlUnverified,
      microBurstPnlUnverifiedAt:
        previous.microBurstPnlUnverified === true
          ? previous.microBurstPnlUnverifiedAt
          : close.microBurstPnlUnverifiedAt,
    };
    const ownsPatch = () => {
      const current = store.get();
      return (
        sameIdentity('IDLE') &&
        Object.entries(patch).every(([key, value]) => current[key as keyof BotState] === value)
      );
    };
    try {
      store.set(patch);
      await store.flush?.();
    } catch (error) {
      if (ownsPatch())
        store.set({
          mode: previous.mode,
          bracketsAttached: previous.bracketsAttached,
          microStopSubmission: previous.microStopSubmission,
          microStopUncertainty: previous.microStopUncertainty,
          microBurstStopMove: previous.microBurstStopMove,
          microBurstActiveStopKey: previous.microBurstActiveStopKey,
          microBurstExitState: previous.microBurstExitState,
          lastExitAt: previous.lastExitAt,
          lastExitReason: previous.lastExitReason,
          microBurstPnlUnverified: previous.microBurstPnlUnverified,
          microBurstPnlUnverifiedAt: previous.microBurstPnlUnverifiedAt,
          microProtectionBlocked: true,
        });
      else store.set({ microProtectionBlocked: true });
      throw error;
    }
    if (this.deps.stopCoordinator && !ownsPatch()) {
      store.set({ microProtectionBlocked: true });
      return false;
    }
    return true;
  }

  roundQuantity(quantity: number, filters: SymbolFilters): number {
    const scale = 10 ** filters.qtyPrecision;
    return Number((Math.floor(quantity * scale) / scale).toFixed(filters.qtyPrecision));
  }

  roundPrice(price: number, filters: SymbolFilters): number {
    const precision = Number.isInteger(filters.pricePrecision) ? filters.pricePrecision : 2;
    return Number(price.toFixed(precision));
  }

  roundStopPriceForSide(side: Side, price: number, filters: SymbolFilters): number {
    const tickSize = filters.tickSize;
    if (!Number.isFinite(tickSize) || tickSize <= 0) return this.roundPrice(price, filters);
    const ticks = price / tickSize;
    const roundedTicks = side === 'LONG' ? Math.ceil(ticks - 1e-12) : Math.floor(ticks + 1e-12);
    return Number((roundedTicks * tickSize).toFixed(filters.pricePrecision));
  }

  isBetterStop(side: Side, next: number, previous?: number): boolean {
    if (previous === undefined) return true;
    return side === 'LONG' ? next > previous : next < previous;
  }

  bracketPrice(
    side: Side,
    entryPrice: number,
    roe: number,
    leverage: number,
    kind: 'STOP' | 'TP',
  ): number {
    const move = Math.abs(roe) / leverage;
    if (kind === 'STOP') {
      return side === 'LONG' ? entryPrice * (1 - move) : entryPrice * (1 + move);
    }
    return side === 'LONG' ? entryPrice * (1 + move) : entryPrice * (1 - move);
  }

  async ensureBrackets(
    symbol: string,
    side: Side,
    entryPrice: number,
    leverage: number,
    _position: PositionInfo,
    botState: BotState,
    roeOverrides?: { stopRoe: number; takeProfitRoe: number },
  ): Promise<{ stopPrice?: number; takeProfitPrice?: number }> {
    const { exchange, logger } = this.deps;
    const openOrders = await exchange.listCloseOrdersForSide(symbol, side);
    const stopOrders = openOrders.filter((order) => order.type.includes('STOP'));
    const tpOrders = openOrders.filter((order) => order.type.includes('TAKE_PROFIT'));
    const hasSL = stopOrders.length > 0;
    const hasTP = tpOrders.length > 0;
    let activeStopPrice = hasSL
      ? side === 'LONG'
        ? Math.max(...stopOrders.map((order) => order.stopPrice))
        : Math.min(...stopOrders.map((order) => order.stopPrice))
      : undefined;
    let activeTakeProfitPrice = tpOrders[0]?.stopPrice;
    if (hasSL && hasTP) {
      return { stopPrice: activeStopPrice, takeProfitPrice: activeTakeProfitPrice };
    }

    await this.deps.logTradeEvent(symbol, 'BRACKET_MISSING', {
      tradeId: botState.lastTradeId,
      reason: !hasSL && !hasTP ? 'SL_AND_TP_MISSING' : !hasSL ? 'SL_MISSING' : 'TP_MISSING',
      metadata: { hasSL, hasTP },
    });

    const filters = await exchange.getSymbolFilters(symbol, leverage);
    const protectionConfig = this.deps.getProtectionConfig(symbol);
    if (!hasSL) {
      const configuredStopPrice = this.roundPrice(
        this.bracketPrice(
          side,
          entryPrice,
          roeOverrides?.stopRoe ?? botState.lastStopRoe ?? protectionConfig?.hardStopRoe ?? -0.15,
          leverage,
          'STOP',
        ),
        filters,
      );
      const rememberedStops = [
        botState.lastTrailStop,
        botState.lastBreakEvenStop,
        botState.lastStopPrice,
        botState.highestRatchetStop,
      ].filter((value): value is number => Number.isFinite(value));
      const stopPrice = rememberedStops.reduce(
        (best, remembered) => (this.isBetterStop(side, remembered, best) ? remembered : best),
        configuredStopPrice,
      );
      await exchange.placeStopClose(symbol, side, stopPrice);
      activeStopPrice = stopPrice;
      logger.info('position_brackets_created', { symbol, side, stopPrice, recreated: true });
      await this.deps.logTradeEvent(symbol, 'BRACKET_RECREATED', {
        tradeId: botState.lastTradeId,
        newStop: stopPrice,
        reason: 'SL_RECREATED',
      });
    }
    if (!hasTP) {
      const tpPrice = this.roundPrice(
        this.bracketPrice(
          side,
          entryPrice,
          roeOverrides?.takeProfitRoe ??
            botState.lastTakeProfitRoe ??
            protectionConfig?.tpRoe ??
            0.25,
          leverage,
          'TP',
        ),
        filters,
      );
      await exchange.placeTpClose(symbol, side, tpPrice);
      activeTakeProfitPrice = tpPrice;
      logger.info('position_brackets_created', { symbol, side, tpPrice, recreated: true });
      await this.deps.logTradeEvent(symbol, 'BRACKET_RECREATED', {
        tradeId: botState.lastTradeId,
        newTp: tpPrice,
        reason: 'TP_RECREATED',
      });
    }
    return { stopPrice: activeStopPrice, takeProfitPrice: activeTakeProfitPrice };
  }

  async replaceBracketsForNewEntryPrice(
    symbol: string,
    side: Side,
    newEntryPrice: number,
    leverage: number,
    _position: PositionInfo,
    botState: BotState,
  ): Promise<void> {
    const { exchange, logger } = this.deps;
    const openOrders = await exchange.listCloseOrdersForSide(symbol, side);
    for (const order of openOrders) {
      try {
        await exchange.cancelOrderById(symbol, order.orderId);
      } catch (error) {
        logger.warn('position_bracket_cancel_failed', {
          symbol,
          side,
          orderId: order.orderId,
          error: String(error),
        });
      }
    }
    const filters = await exchange.getSymbolFilters(symbol, leverage);
    const protectionConfig = this.deps.getProtectionConfig(symbol);
    const stopPrice = this.roundPrice(
      this.bracketPrice(
        side,
        newEntryPrice,
        botState.lastStopRoe ?? protectionConfig?.hardStopRoe ?? -0.15,
        leverage,
        'STOP',
      ),
      filters,
    );
    const tpPrice = this.roundPrice(
      this.bracketPrice(
        side,
        newEntryPrice,
        botState.lastTakeProfitRoe ?? protectionConfig?.tpRoe ?? 0.25,
        leverage,
        'TP',
      ),
      filters,
    );
    await exchange.placeStopClose(symbol, side, stopPrice);
    await exchange.placeTpClose(symbol, side, tpPrice);
    logger.info('position_brackets_replaced_for_new_entry', {
      symbol,
      side,
      newEntryPrice,
      stopPrice,
      tpPrice,
    });
    await this.deps.logTradeEvent(symbol, 'BRACKET_RECREATED', {
      tradeId: botState.lastTradeId,
      newStop: stopPrice,
      newTp: tpPrice,
      reason: 'QUANTITY_CHANGED_ENTRY_PRICE_UPDATED',
      metadata: { newEntryPrice, leverage },
    });
  }

  async reconcilePositionSize(input: {
    symbol: string;
    side: Side;
    leverage: number;
    position: PositionInfo;
    botState: BotState;
    symbolState: StateStore;
  }): Promise<{ changed: boolean }> {
    const previousQty = input.botState.lastEntryQty;
    const currentQty = input.position.qtyAbs;
    if (!Number.isFinite(currentQty) || currentQty <= 0) return { changed: false };

    if (!Number.isFinite(previousQty) || (previousQty ?? 0) <= 0) {
      input.symbolState.set({
        ownershipStatus: 'TAINTED',
        eligibleForBotMetrics: false,
        metricsExclusionReason: 'MANAGED_QUANTITY_BASELINE_MISSING',
        lastEntryQty: currentQty,
      });
      this.deps.logger.warn('position_managed_position_tainted', {
        symbol: input.symbol,
        side: input.side,
        previousQty,
        currentQty,
        reason: 'MANAGED_QUANTITY_BASELINE_MISSING',
        action: 'CONTINUE_MANAGEMENT_TAINTED',
      });
      return { changed: true };
    }

    const managedQty = previousQty as number;
    const quantityTolerance = Math.max(1e-12, managedQty * 1e-6);
    if (Math.abs(currentQty - managedQty) <= quantityTolerance) return { changed: false };

    const reason =
      currentQty > managedQty ? 'EXTERNAL_QUANTITY_INCREASE' : 'EXTERNAL_QUANTITY_REDUCTION';
    input.symbolState.set({
      ownershipStatus: 'TAINTED',
      eligibleForBotMetrics: false,
      metricsExclusionReason: reason,
      lastEntryQty: currentQty,
    });
    this.deps.logger.warn('position_managed_position_tainted', {
      symbol: input.symbol,
      side: input.side,
      previousQty,
      currentQty,
      reason,
      action: 'CONTINUE_MANAGEMENT_TAINTED',
    });
    return { changed: true };
  }

  async moveCloseStop(params: SafeStopMoveInput): Promise<SafeStopMoveResult> {
    const { exchange, logger } = this.deps;
    const baseMetadata = {
      symbol: params.symbol,
      side: params.side,
      tradeId: params.tradeId,
      entryPrice: params.entryPrice,
      markPrice: params.markPrice,
      newStopPrice: params.newStopPrice,
      peakRoe: params.peakRoe,
      currentRoe: params.currentRoe,
      protectedRoe: params.protectedRoe,
      reason: params.reason,
    };

    const skip = async (
      reason: SafeStopMoveSkipReason,
      oldStopPrice?: number,
      extra: Record<string, unknown> = {},
    ): Promise<SafeStopMoveResult> => {
      const metadata = { ...baseMetadata, oldStopPrice, skipReason: reason, ...extra };
      logger.warn('position_safe_stop_move_skipped', metadata);
      await this.deps.logTradeEvent(params.symbol, 'SAFE_STOP_MOVE_SKIPPED', {
        tradeId: params.tradeId,
        price: params.markPrice,
        roe: params.currentRoe,
        oldStop: oldStopPrice,
        newStop: params.newStopPrice,
        reason,
        metadata,
      });
      return { moved: false, reason, oldStopPrice, newStopPrice: params.newStopPrice };
    };

    if (!Number.isFinite(params.entryPrice) || params.entryPrice <= 0) return skip('missing_entry');
    if (!Number.isFinite(params.leverage) || params.leverage <= 0) {
      return skip('missing_leverage');
    }
    if (!Number.isFinite(params.quantity) || params.quantity <= 0 || !params.position?.qtyAbs) {
      return skip('missing_quantity');
    }

    const livePosition = await exchange.readActivePosition(params.symbol, params.side);
    if (!livePosition || livePosition.qtyAbs <= 0) return skip('missing_position');

    const beforeOrders = await exchange.listCloseOrdersForSide(params.symbol, params.side);
    const oldStops = beforeOrders.filter(
      (order) => order.type === 'STOP_MARKET' || order.type === 'STOP',
    );
    const oldStopPrice = oldStops.length
      ? params.side === 'LONG'
        ? Math.max(...oldStops.map((order) => order.stopPrice))
        : Math.min(...oldStops.map((order) => order.stopPrice))
      : undefined;
    const stopImproved = this.isBetterStop(params.side, params.newStopPrice, oldStopPrice);
    if (!stopImproved) return skip('stop_not_improved', oldStopPrice, { stopImproved });

    const immediateTriggerRisk = this.wouldStopTriggerImmediately(
      params.side,
      params.newStopPrice,
      params.markPrice,
      this.deps.getImmediateTriggerBufferPct(),
    );
    if (immediateTriggerRisk) {
      return skip('immediate_trigger_risk', oldStopPrice, { immediateTriggerRisk });
    }

    try {
      if (params.useClosePosition) {
        for (const stop of oldStops) await exchange.cancelOrderById(params.symbol, stop.orderId);
        try {
          await exchange.placeStopClose(params.symbol, params.side, params.newStopPrice);
        } catch (placementError) {
          if (oldStopPrice !== undefined) {
            try {
              await exchange.placeStopClose(params.symbol, params.side, oldStopPrice);
              logger.warn('position_safe_stop_move_previous_stop_restored', {
                ...baseMetadata,
                oldStopPrice,
                error: String(placementError),
              });
            } catch (restoreError) {
              logger.error('position_safe_stop_move_previous_stop_restore_failed', {
                ...baseMetadata,
                oldStopPrice,
                placementError: String(placementError),
                restoreError: String(restoreError),
              });
            }
          }
          throw placementError;
        }
      } else {
        await exchange.placeStopClose(
          params.symbol,
          params.side,
          params.newStopPrice,
          livePosition.qtyAbs,
        );
        for (const stop of oldStops) await exchange.cancelOrderById(params.symbol, stop.orderId);
      }

      const afterOrders = await exchange.listCloseOrdersForSide(params.symbol, params.side);
      const hasSLAfter = afterOrders.some(
        (order) => order.type === 'STOP_MARKET' || order.type === 'STOP',
      );
      const hasTPAfter = afterOrders.some(
        (order) => order.type === 'TAKE_PROFIT_MARKET' || order.type === 'TAKE_PROFIT',
      );
      if (!hasSLAfter || !hasTPAfter) {
        logger.warn('position_safe_stop_move_bracket_verify_warning', {
          ...baseMetadata,
          oldStopPrice,
          hasSLAfter,
          hasTPAfter,
        });
      }
      logger.info('position_safe_stop_moved', {
        ...baseMetadata,
        oldStopPrice,
        hasSLAfter,
        hasTPAfter,
      });
      await this.deps.logTradeEvent(params.symbol, 'SL_MOVED', {
        tradeId: params.tradeId,
        price: params.markPrice,
        roe: params.currentRoe,
        oldStop: oldStopPrice,
        newStop: params.newStopPrice,
        reason: params.reason,
        metadata: {
          ...baseMetadata,
          oldStopPrice,
          hasSLAfter,
          hasTPAfter,
          stopImproved: true,
          immediateTriggerRisk: false,
        },
      });
      return {
        moved: true,
        oldStopPrice,
        newStopPrice: params.newStopPrice,
        hasSLAfter,
        hasTPAfter,
      };
    } catch (error) {
      const metadata = { ...baseMetadata, oldStopPrice, error: String(error) };
      logger.error('position_safe_stop_move_failed', metadata);
      await this.deps.logTradeEvent(params.symbol, 'SAFE_STOP_MOVE_FAILED', {
        tradeId: params.tradeId,
        price: params.markPrice,
        roe: params.currentRoe,
        oldStop: oldStopPrice,
        newStop: params.newStopPrice,
        reason: 'exchange_error',
        metadata,
      });
      return {
        moved: false,
        reason: 'exchange_error',
        oldStopPrice,
        newStopPrice: params.newStopPrice,
        error: String(error),
      };
    }
  }

  private wouldStopTriggerImmediately(
    side: Side,
    stopPrice: number,
    markPrice: number,
    bufferPct: number,
  ): boolean {
    if (!Number.isFinite(stopPrice) || !Number.isFinite(markPrice) || markPrice <= 0) return true;
    return side === 'LONG'
      ? stopPrice >= markPrice * (1 - bufferPct)
      : stopPrice <= markPrice * (1 + bufferPct);
  }
}
