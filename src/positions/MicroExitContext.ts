/**
 * Builds the exit context the micro position manager decides on, from the
 * executable book, reconciled exit costs and live market evidence. Missing
 * economics never become an invented price (NaN), they only advance the clock.
 */
import type { BotState } from '../shared/types';
import type { TradingExchangePort } from '../exchange/Exchange';
import type { StateStore } from '../persistence/StateStore';
import type {
  MicroBurstExitContext,
  OrderBookSnapshot,
} from '../strategies/micro-burst/domain/MicroBurstTypes';
import type { MicroBurstExitMarketSnapshot } from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import type { MicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import { microBurstExecutableExitEconomics } from '../strategies/micro-burst/domain/MicroBurstExecutableExitEconomics';
import { readMicroBurstNextObstacle } from '../strategies/micro-burst/application/MicroBurstLiveExitEvidence';
import type { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';
import type { ProspectiveExitObservation } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitObserver';

export interface ContextualExitInputs {
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  structuralStop: number;
  destination: number;
}

/** Exit context for a position frozen under the MICRO trade policy. */
export async function readContextualExitContext(
  deps: {
    exchange: TradingExchangePort;
    readBook: (symbol: string) => OrderBookSnapshot | undefined;
  },
  symbol: string,
  botState: BotState,
  policy: MicroBurstTradePolicy,
  market: MicroBurstExitMarketSnapshot | null,
  inputs: ContextualExitInputs,
): Promise<MicroBurstExitContext> {
  const { side, entryPrice, structuralStop, destination } = inputs;
  let economics: ReturnType<typeof microBurstExecutableExitEconomics> = null;
  try {
    const position = await deps.exchange.readFreshActivePosition?.(symbol, side);
    if (
      position &&
      position.qtyAbs === botState.lastEntryQty &&
      botState.lastOrderId &&
      botState.microBurstEntrySubmittedAtMs !== undefined
    ) {
      const costs = await deps.exchange.readMicroBurstExitCosts?.(
        symbol,
        botState.lastOrderId,
        position.qtyAbs,
        botState.microBurstEntrySubmittedAtMs,
      );
      const now = Date.now();
      if (
        costs &&
        costs.observedAtMs <= now &&
        now - costs.observedAtMs <= policy.config.exitIntelligenceMaxObservationGapMs &&
        market?.volatilityBps !== undefined
      ) {
        economics = microBurstExecutableExitEconomics(
          {
            book: deps.readBook(symbol),
            side,
            quantity: position.qtyAbs,
            observedAtMs: now,
            costObservedAtMs: costs.observedAtMs,
            costSource: 'BINANCE_RECONCILED_EXIT_COSTS',
            residualCostBps: Math.max(
              costs.residualCostBps,
              policy.config.exitEstimatedRoundTripCostBps,
            ),
            volatilityBps: market.volatilityBps,
          },
          policy.config,
        );
      }
    }
  } catch {
    /* Missing economics advance the independent blind clock, not fabricated MFE. */
  }
  const nextConfirmedObstacle =
    economics &&
    (side === 'LONG' ? economics.exitPrice >= destination : economics.exitPrice <= destination)
      ? await readMicroBurstNextObstacle(
          deps.exchange,
          symbol,
          side,
          destination,
          policy.config,
          Date.now(),
        )
      : undefined;
  const now = Date.now();
  const price = economics?.exitPrice ?? NaN;
  const priceReturn =
    side === 'LONG' ? (price - entryPrice) / entryPrice : (entryPrice - price) / entryPrice;
  return {
    currentPrice: price,
    entryPrice,
    priceReturn,
    unrealizedRoe: priceReturn * (botState.lastLeverage ?? NaN),
    peakPrice: entryPrice,
    troughPrice: entryPrice,
    structuralInvalidationPrice: structuralStop,
    destinationPrice: destination,
    currentStopPrice: botState.lastStopPrice ?? null,
    timeInTradeMs: now - (botState.lastEntryAt ?? NaN),
    observedAtMs: now,
    momentumDecayFlag: false,
    anomalyExitFlag: false,
    currentBookPressure: market?.currentBookPressure ?? null,
    currentBtcContext: market?.currentBtcContext ?? null,
    marketEvidence: market?.marketEvidence ?? null,
    leverage: botState.lastLeverage ?? NaN,
    executableEconomics: economics ?? undefined,
    nextConfirmedObstacle,
  };
}

/**
 * Exit context from the last market price for positions without a frozen trade
 * policy; also persists peak/trough excursion on the symbol state.
 */
export function legacyExitContext(
  botState: BotState,
  symbolState: StateStore,
  market: MicroBurstExitMarketSnapshot,
  inputs: ContextualExitInputs,
): MicroBurstExitContext {
  const { side, entryPrice, structuralStop, destination } = inputs;
  const peakPrice = Math.max(botState.microBurstPeakPrice ?? entryPrice, market.currentPrice);
  const troughPrice = Math.min(botState.microBurstTroughPrice ?? entryPrice, market.currentPrice);
  const leverage = botState.lastActualLeverage ?? botState.lastLeverage ?? 1;
  const priceReturn =
    side === 'LONG'
      ? (market.currentPrice - entryPrice) / entryPrice
      : (entryPrice - market.currentPrice) / entryPrice;
  symbolState.set({
    microBurstPeakPrice: peakPrice,
    microBurstTroughPrice: troughPrice,
    peakRoe: Math.max(botState.peakRoe ?? 0, priceReturn * leverage),
    lowestRoe: Math.min(botState.lowestRoe ?? 0, priceReturn * leverage),
  });
  return {
    unrealizedRoe: priceReturn * leverage,
    priceReturn,
    currentPrice: market.currentPrice,
    entryPrice,
    peakPrice,
    troughPrice,
    structuralInvalidationPrice: structuralStop,
    destinationPrice: destination,
    currentStopPrice: botState.lastStopPrice ?? null,
    timeInTradeMs: Math.max(0, market.observedAtMs - (botState.lastEntryAt ?? 0)),
    observedAtMs: market.observedAtMs,
    momentumDecayFlag: false,
    anomalyExitFlag: false,
    currentBookPressure: market.currentBookPressure,
    currentBtcContext: market.currentBtcContext,
    marketEvidence: market.marketEvidence,
    leverage,
  };
}

/** Research only: feed the prospective-exit observer what the live manager saw. */
export function publishProspectiveObservation(
  bus: MicroBurstProspectiveExitEventBus | undefined,
  enabled: boolean,
  book: OrderBookSnapshot | undefined,
  entryId: string | undefined,
  side: 'LONG' | 'SHORT',
  quantity: number | undefined,
  context: MicroBurstExitContext,
): void {
  const observedAtMs = context.observedAtMs;
  if (
    !bus ||
    !enabled ||
    !entryId ||
    quantity === undefined ||
    !Number.isFinite(quantity) ||
    typeof observedAtMs !== 'number' ||
    !Number.isFinite(observedAtMs)
  )
    return;
  const levels = side === 'LONG' ? (book?.bidDepth ?? []) : (book?.askDepth ?? []);
  let availableQuantity = 0;
  let levelsUsed = 0;
  for (const level of levels) {
    if (!Number.isFinite(level.qty) || level.qty < 0) break;
    availableQuantity += level.qty;
    levelsUsed++;
    if (availableQuantity >= quantity) break;
  }
  const quantityCovered = book?.status === 'HEALTHY' && availableQuantity >= quantity;
  const economics = context.executableEconomics;
  const observation: ProspectiveExitObservation = {
    eventAtMs: observedAtMs,
    receivedAtMs: Math.max(observedAtMs, book?.observedAtMs ?? observedAtMs),
    evaluatedAtMs: Date.now(),
    context,
    executionAssumptions: {
      roundTripCostBps: economics?.residualCostBps ?? null,
      feeBps: null,
      slippageBps: null,
      source: economics ? 'MICRO_EXIT_ECONOMICS' : 'UNAVAILABLE',
    },
    depth: book
      ? {
          status: book.status,
          observedAtMs: book.observedAtMs,
          requiredQuantity: quantity,
          availableQuantity,
          levelsUsed,
          quantityCovered,
        }
      : null,
    inputProvenance: {
      btcAvailable: context.currentBtcContext !== null,
      flowAvailable: context.marketEvidence !== null,
      structureAvailable:
        Number.isFinite(context.structuralInvalidationPrice) &&
        Number.isFinite(context.destinationPrice),
      quality: {
        source: 'TRADING_SERVICE_CONSUMED_EXIT_CONTEXT',
        economicsAvailable: economics !== undefined,
        depthAvailable: book !== undefined,
      },
    },
    ...(quantityCovered && economics
      ? {}
      : {
          gap: {
            kind: economics ? 'DEPTH' : 'UNKNOWN',
            fromMs: observedAtMs,
            toMs: observedAtMs,
            reason: economics
              ? 'INSUFFICIENT_EXECUTABLE_DEPTH'
              : 'EXECUTABLE_ECONOMICS_UNAVAILABLE',
          },
        }),
  };
  bus.publishObservation(entryId, observation);
}
