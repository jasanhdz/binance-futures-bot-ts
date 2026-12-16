/**
 * Per-symbol supervision of open positions.
 *
 * - Micro-burst positions: confirm the durable stop first (protection before
 *   strategy), then build the exit context and route it to the micro position
 *   manager. Only an explicit RECOVERY_REQUIRED verdict triggers an emergency
 *   close; unknown/read failures quarantine and alert instead.
 * - Manual/external and retired-strategy positions: generic brackets,
 *   break-even and trailing (StrategyPositionLifecycleCore).
 * - Flat symbols: adoption of manually opened exchange positions.
 */
import type { BotState } from '../shared/types';
import type { Logger } from '../observability/Logger';
import type { TradingExchangePort } from '../exchange/Exchange';
import type { TradingSettings } from '../config/TradingSettings';
import type { StateStore } from '../persistence/StateStore';
import type { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import type { StrategyIdentity } from '../strategies/StrategyIdentity';
import type { PositionManagerRouter } from '../strategies/PositionManagerRouter';
import { externalLifecyclePolicy } from '../strategies/StrategyLifecyclePolicy';
import { resolveStrategyOwnership } from '../strategies/StrategyPositionOwnership';
import { isMicroBurstPolicy } from '../strategies/MicroBurstLegacy';
import { isMicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import type { OrderBookSnapshot } from '../strategies/micro-burst/domain/MicroBurstTypes';
import type { MicroBurstExitMarketSnapshot } from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import type { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';
import type { DurableCloseCoordinator } from '../execution/DurableCloseCoordinator';
import type { TradeNotifier } from '../notifications/TradeNotifier';
import type { PositionProtectionService } from './PositionProtectionService';
import type { PositionRecoveryService } from './PositionRecoveryService';
import type { StrategyPositionLifecycleCore } from './StrategyPositionLifecycleCore';
import {
  legacyExitContext,
  publishProspectiveObservation,
  readContextualExitContext,
} from './MicroExitContext';

type ManagedContext = { symbol: string; botState: BotState; symbolState: StateStore };

export interface PositionSupervisorDeps {
  exchange: TradingExchangePort;
  logger: Logger;
  settings: Pick<TradingSettings, 'getMicroBurstConfig'>;
  microBurstIdentity: StrategyIdentity;
  states: SymbolStateRegistry;
  close: Pick<DurableCloseCoordinator, 'blocksPosition' | 'reconcile' | 'closeManaged'>;
  protection: PositionProtectionService;
  lifecycle: Pick<StrategyPositionLifecycleCore, 'manage'>;
  router: Pick<PositionManagerRouter<ManagedContext>, 'route'>;
  market: {
    readMicroBurstExitMarket(symbol: string, sinceMs?: number): MicroBurstExitMarketSnapshot | null;
    readMicroBurstExecutionBook(symbol: string): OrderBookSnapshot | undefined;
  };
  recovery: Pick<PositionRecoveryService, 'tryAdoptManualPositionRuntime'>;
  notifier: Pick<TradeNotifier, 'error'>;
  prospective?: MicroBurstProspectiveExitEventBus;
}

const MANAGED_POSITION_KEYS = [
  'lastTradeId',
  'lastOrderId',
  'lastSide',
  'lastStrategy',
  'positionOwner',
  'mode',
  'lastEntryAt',
  'lastEntryQty',
  'lastEntryPrice',
  'ownershipStatus',
] as const;

export class PositionSupervisor {
  constructor(private readonly deps: PositionSupervisorDeps) {}

  /** One supervision pass for a symbol with an open (or recovering) position. */
  async supervise(symbol: string): Promise<void> {
    const symbolState = this.deps.states.forSymbol(symbol);
    const botState = symbolState.get();
    if (botState.mode === 'IDLE') return;
    try {
      await this.managePositionByOwner(symbol, botState, symbolState);
    } catch (error) {
      this.deps.logger.warn('Process error', { symbol, error: String(error) });
    }
  }

  /** Adopts a manually opened exchange position on a flat symbol. */
  async adopt(symbol: string): Promise<void> {
    if (this.deps.states.forSymbol(symbol).get().mode !== 'IDLE') return;
    try {
      await this.deps.recovery.tryAdoptManualPositionRuntime(symbol);
    } catch (error) {
      this.deps.logger.warn('Process error', { symbol, error: String(error) });
    }
  }

  async managePositionByOwner(
    symbol: string,
    botState: BotState,
    symbolState: StateStore,
  ): Promise<void> {
    const ownership = resolveStrategyOwnership(botState);
    if (ownership.status === 'EXTERNAL' || ownership.status === 'LEGACY_RETIRED') {
      // Manual/external positions and positions left by retired strategies keep
      // generic protective mechanics only (brackets, break-even, trailing).
      await this.deps.lifecycle.manage(externalLifecyclePolicy(), {
        symbol,
        botState,
        symbolState,
      });
      return;
    }
    if (ownership.status !== 'OWNED' || ownership.strategyId !== 'MICRO_BURST') {
      this.deps.logger.error('strategy_position_ownership_recovery_required', {
        symbol,
        tradeId: botState.lastTradeId,
        ownership,
      });
      return;
    }
    const identity = this.deps.microBurstIdentity;
    if (!(await this.superviseMicroProtection(symbol, botState, symbolState))) return;
    await this.evaluateMicroExit(identity, symbol, botState, symbolState);
  }

  /** Returns true when the position is protected and exit evaluation may proceed. */
  private async superviseMicroProtection(
    symbol: string,
    botState: BotState,
    symbolState: StateStore,
  ): Promise<boolean> {
    const { close, protection, logger, notifier } = this.deps;
    const expected = { ...botState };
    const sameManagedPosition = () => {
      const current = symbolState.get();
      return MANAGED_POSITION_KEYS.every((key) => current[key] === expected[key]);
    };
    if (close.blocksPosition(symbol, botState.lastTradeId)) {
      await close.reconcile((s) => this.deps.states.forSymbol(s), protection);
      return false;
    }
    let recoveryRequired = false;
    try {
      const verdict = await protection.superviseMicroStop(symbol, botState, symbolState);
      if (!sameManagedPosition()) return false;
      if (verdict.status === 'MISSING') {
        symbolState.set({ microProtectionBlocked: true });
        const reconciled = await protection.reconcileMissingMicroPosition(symbol, symbolState);
        logger.warn('micro_position_missing_during_supervision', {
          symbol,
          tradeId: botState.lastTradeId,
          reason: reconciled ? 'MICRO_FLAT_ACCOUNTING_PENDING' : 'MICRO_FLAT_NOT_CONFIRMED',
        });
        return false;
      }
      if (verdict.status === 'PROTECTED') {
        // Stop evidence does not resolve an ambiguous entry or unverified PnL.
        symbolState.set({
          microProtectionBlocked: false,
          microStopSubmission: undefined,
          bracketsAttached: true,
        });
        await symbolState.flush?.();
        return true;
      }
      if (verdict.status !== 'RECOVERY_REQUIRED') {
        symbolState.set({ microProtectionBlocked: true, bracketsAttached: false });
        await symbolState.flush?.();
        logger.warn('micro_stop_supervision_unknown', {
          symbol,
          tradeId: botState.lastTradeId,
          status: verdict.status,
          reason: verdict.reason,
        });
        await notifier.error(symbol, 'MICRO STOP SUPERVISION UNKNOWN', verdict.reason);
        return false;
      }
      recoveryRequired = true;
      throw new Error(verdict.reason ?? 'MICRO_STOP_RECOVERY_REQUIRED');
    } catch (error) {
      if (!sameManagedPosition()) return false;
      symbolState.set({ microProtectionBlocked: true, bracketsAttached: false });
      logger.error('micro_stop_recovery_pending', {
        symbol,
        tradeId: botState.lastTradeId,
        error: String(error),
      });
      // Read, persistence and reconciliation failures are not proof that an
      // emergency market close is required. Only the explicit verdict is.
      if (!recoveryRequired) {
        await notifier.error(symbol, 'MICRO PROTECTION UNKNOWN', error);
        return false;
      }
      try {
        if (botState.lastSide) await close.closeManaged(symbol, symbolState, protection, botState);
      } catch (recoveryError) {
        logger.error('micro_stop_recovery_emergency_close_failed', {
          symbol,
          tradeId: botState.lastTradeId,
          error: String(recoveryError),
        });
      }
      await notifier.error(symbol, 'MICRO STOP RECOVERY', error);
      return false;
    }
  }

  private async evaluateMicroExit(
    identity: StrategyIdentity,
    symbol: string,
    botState: BotState,
    symbolState: StateStore,
  ): Promise<void> {
    const { market, router, logger, settings } = this.deps;
    const exitMarket = market.readMicroBurstExitMarket(symbol, botState.lastEntryAt);
    const side = botState.lastSide;
    const entryPrice = botState.lastEntryPrice;
    const structuralStop = botState.microBurstStructuralStopPrice ?? botState.lastStopPrice;
    const destination = botState.microBurstDestinationPrice;
    const prospectiveEnabled =
      settings.getMicroBurstConfig().prospectiveValidation?.enabled === true;
    const observe = (context: Parameters<typeof publishProspectiveObservation>[6]) =>
      publishProspectiveObservation(
        this.deps.prospective,
        prospectiveEnabled,
        market.readMicroBurstExecutionBook(symbol),
        botState.lastTradeId,
        side!,
        botState.lastEntryQty,
        context,
      );

    if (isMicroBurstPolicy(botState.lastStrategyVersion)) {
      const policy = botState.microBurstTradePolicy;
      const stored = {
        ...identity,
        strategyVersion: botState.lastStrategyVersion,
        configHash: botState.lastConfigHash,
        codeCommitSha: botState.lastCodeCommitSha ?? '',
      };
      if (
        !isMicroBurstTradePolicy(policy, stored) ||
        !side ||
        !entryPrice ||
        !structuralStop ||
        !destination
      ) {
        await router.route(identity, { symbol, botState, symbolState });
        return;
      }
      const exitContext = await readContextualExitContext(
        { exchange: this.deps.exchange, readBook: (s) => market.readMicroBurstExecutionBook(s) },
        symbol,
        botState,
        policy,
        exitMarket,
        { side, entryPrice, structuralStop, destination },
      );
      observe(exitContext);
      await router.route(identity, {
        symbol,
        botState: symbolState.get(),
        symbolState,
        strategyMode: 'LIVE',
        side,
        exitContext,
      } as ManagedContext);
      return;
    }

    if (
      !exitMarket ||
      !side ||
      !entryPrice ||
      !structuralStop ||
      !destination ||
      exitMarket.observedAtMs < (botState.lastEntryAt ?? 0)
    ) {
      logger.warn('micro_burst_live_exit_context_unavailable', {
        symbol,
        tradeId: botState.lastTradeId,
      });
      if (settings.getMicroBurstConfig().exitPolicy?.contextualPolicyVersion) {
        // Missing market context supplies only deadline evidence, never an invented price.
        await router.route(identity, { symbol, botState, symbolState });
      }
      return;
    }
    const exitContext = legacyExitContext(botState, symbolState, exitMarket, {
      side,
      entryPrice,
      structuralStop,
      destination,
    });
    const managementContext = {
      symbol,
      botState: symbolState.get(),
      symbolState,
      strategyMode: 'LIVE',
      side,
      exitContext,
    };
    observe(exitContext);
    const routed = await router.route(identity, managementContext as ManagedContext);
    if (routed.status === 'RECOVERY_REQUIRED') {
      logger.error('strategy_position_manager_recovery_required', {
        symbol,
        tradeId: botState.lastTradeId,
        strategyId: identity.strategyId,
        reason: routed.reason,
      });
    }
  }
}
