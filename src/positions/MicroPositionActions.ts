import { isMicroBurstPolicy, isMicroBurstStrategy } from '../strategies/MicroBurstLegacy';
import { isMicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import type { MicroBurstPositionManagerExecution } from '../strategies/micro-burst/application/MicroBurstPositionManager';
import type { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';
import type { TradingExchangePort } from '../exchange/Exchange';
import type { DurableCloseCoordinator } from '../execution/DurableCloseCoordinator';
import type { DurableStopCoordinator } from '../execution/DurableStopCoordinator';
import type { PositionProtectionService } from './PositionProtectionService';

/**
 * Exchange actions the micro position manager may take on an open position:
 * close through the durable close journal, tighten the stop through the durable
 * stop journal. Contextual decisions are authorized only for the exact frozen
 * trade (ownership, ids, policy digest).
 */
export function createMicroPositionActions(deps: {
  exchange: Pick<TradingExchangePort, 'getSymbolFilters' | 'readActivePosition'>;
  close: DurableCloseCoordinator;
  stop: DurableStopCoordinator;
  protection: PositionProtectionService;
  prospective?: MicroBurstProspectiveExitEventBus;
}): MicroBurstPositionManagerExecution {
  return {
    authorizeContextual: (context, digest) => {
      const state = context.symbolState.get();
      return (
        state.positionOwner === 'BOT' &&
        isMicroBurstStrategy(state.lastStrategy) &&
        isMicroBurstPolicy(state.lastStrategyVersion) &&
        state.lastStrategyFreezeState === 'FROZEN_LIVE' &&
        state.lastTradeId === context.botState.lastTradeId &&
        state.lastOrderId === context.botState.lastOrderId &&
        state.mode === context.botState.mode &&
        isMicroBurstTradePolicy(state.microBurstTradePolicy, {
          strategyId: 'MICRO_BURST',
          strategyVersion: 'MICRO',
          configHash: state.lastConfigHash,
          codeCommitSha: state.lastCodeCommitSha ?? '',
        }) &&
        state.microBurstTradePolicy.digest === digest
      );
    },
    close: async (context) => {
      const closed = await deps.close.closeManaged(
        context.symbol,
        context.symbolState,
        deps.protection,
        context.botState,
      );
      if (closed)
        deps.prospective?.publishRealPositionClosed(context.botState.lastTradeId ?? '', Date.now());
      return closed;
    },
    moveStop: async (context, decision) => {
      if (decision.requestedStopPrice === undefined) return false;
      const filters = await deps.exchange.getSymbolFilters(
        context.symbol,
        context.exitContext.leverage,
      );
      const target = deps.protection.roundPrice(decision.requestedStopPrice, filters);
      if (isMicroBurstPolicy(context.botState.lastStrategyVersion)) {
        const policy = context.botState.microBurstTradePolicy as { digest: string };
        return deps.stop.tighten(context.symbol, context.symbolState, target, policy.digest);
      }
      const position = await deps.exchange.readActivePosition(context.symbol, context.side);
      if (!position) return false;
      const moved = await deps.protection.moveCloseStop({
        symbol: context.symbol,
        side: context.side,
        tradeId: context.botState.lastTradeId,
        entryPrice: context.exitContext.entryPrice,
        markPrice: context.exitContext.currentPrice,
        leverage: context.exitContext.leverage,
        quantity: position.qtyAbs,
        position,
        newStopPrice: target,
        currentRoe: context.exitContext.unrealizedRoe,
        peakRoe: context.botState.peakRoe ?? 0,
        protectedRoe: 0,
        reason: 'MOVE_SL_BE',
        useClosePosition: false,
      });
      if (moved.moved) {
        context.symbolState.set({
          breakEvenArmed: true,
          breakEvenExecuted: true,
          lastBreakEvenStop: target,
          lastStopPrice: target,
        });
      }
      return moved.moved;
    },
  };
}
