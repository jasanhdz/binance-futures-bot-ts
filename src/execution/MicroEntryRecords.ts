/** State patches and history rows written by the live micro entry flow. */
import type { StateStore } from '../persistence/StateStore';
import type { StrategyIdentity } from '../strategies/StrategyIdentity';
import type {
  StrategyExecutionIntent,
  StrategyExecutionResult,
} from '../strategies/StrategyExecution';
import type { MicroBurstLiveEntryRequest } from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import type { OrderBookSnapshot } from '../strategies/micro-burst/domain/MicroBurstTypes';
import type { MicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import { priceDistanceToBps } from '../strategies/micro-burst/domain/MicroBurstUnits';
import { type TradeHistoryLogger, getPortfolioSessionId } from '../persistence/TradeHistoryLogger';
import { VERIFIED_BOT_TRADE_OWNERSHIP } from '../persistence/TradeOwnership';

type MicroTradePolicy = MicroBurstTradePolicy;
type OpenedExecution = Extract<StrategyExecutionResult, { status: 'OPENED' }>;

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** Everything the final pre-send validation knew, logged with its verdict. */
export function finalValidationSample(
  intent: StrategyExecutionIntent,
  quantity: number,
  book: OrderBookSnapshot | undefined,
  validationAtMs: number,
): Record<string, unknown> {
  const metadata = intent.metadata;
  const inputFreshness =
    metadata.inputFreshness !== null && typeof metadata.inputFreshness === 'object'
      ? (metadata.inputFreshness as Record<string, unknown>)
      : undefined;
  const signalSnapshotAtMs = Number(metadata.signalSnapshotAtMs);
  return {
    executionStage: 'FINAL_PREPARED_SEND',
    symbol: intent.symbol,
    side: intent.side,
    decisionId: typeof metadata.decisionId === 'string' ? metadata.decisionId : null,
    signalId: typeof metadata.signalId === 'string' ? metadata.signalId : undefined,
    validationAtMs,
    signalSnapshotAtMs,
    signalAgeMs: Number.isFinite(signalSnapshotAtMs)
      ? validationAtMs - signalSnapshotAtMs
      : undefined,
    requestAgeMs: validationAtMs - intent.requestedAt,
    bookStatus: book?.status,
    bookObservedAtMs: book?.observedAtMs,
    bookAgeMs:
      book && Number.isFinite(book.observedAtMs) ? validationAtMs - book.observedAtMs : undefined,
    executableSpreadBps:
      book?.bidDepth[0]?.price && book.askDepth[0]?.price
        ? priceDistanceToBps(book.bidDepth[0].price, book.askDepth[0].price)
        : undefined,
    inputFreshness,
    inputFreshnessEvidence:
      inputFreshness === undefined
        ? 'MISSING'
        : {
            schemaVersion: inputFreshness.schemaVersion,
            signalAsOfMs: inputFreshness.signalAsOfMs,
            candleCloseTimeMs: inputFreshness.candleCloseTimeMs,
            hasFlow: inputFreshness.flow !== undefined,
            hasBook: inputFreshness.book !== undefined,
          },
    executableBookEvidence: book
      ? {
          available: true,
          status: book.status,
          observedAtMs: book.observedAtMs,
          bidLevels: book.bidDepth.length,
          askLevels: book.askDepth.length,
        }
      : { available: false },
    quantity,
  };
}

/** Persists the confirmed, protected position as bot-owned (flushed before returning). */
export async function persistOpenedMicroPosition(
  identity: StrategyIdentity,
  request: MicroBurstLiveEntryRequest,
  policy: MicroTradePolicy,
  execution: OpenedExecution,
  symbolState: StateStore,
  tradeId: string,
  requestedLeverage: number,
): Promise<void> {
  const metadata = execution.metadata as Record<string, unknown>;
  symbolState.set({
    mode: request.side === 'LONG' ? 'LONG_RIDE' : 'SHORT_RIDE',
    microBurstTradePolicy: policy,
    microBurstEpisodeId: String(request.diagnostics.episodeId),
    microBurstEntrySubmittedAtMs: request.requestedAt,
    microBurstSettlement: undefined,
    microBurstStopCloseOrderIds: undefined,
    microBurstExternalClose: undefined,
    microBurstStopMove: undefined,
    microBurstActiveStopKey: undefined,
    microBurstExitPolicyDigest: undefined,
    positionOwner: 'BOT',
    tradeOrigin: 'BOT',
    ownershipStatus: 'VERIFIED',
    eligibleForBotMetrics: true,
    metricsExclusionReason: null,
    lastSide: request.side,
    lastEntryPrice: execution.entryPrice,
    lastLeverage: execution.leverage,
    lastActualLeverage: execution.leverage,
    lastRequestedLeverage: requestedLeverage,
    lastEntryAt: execution.openedAt,
    lastTradeId: tradeId,
    lastOrderId: execution.orderId,
    lastStrategy: 'MICRO_BURST',
    lastStrategyVersion: identity.strategyVersion,
    lastStrategyHash: identity.strategyHash,
    lastConfigHash: identity.configHash,
    lastCodeCommitSha: identity.codeCommitSha,
    lastStrategyFreezeState: identity.freezeState,
    lastEntryQty: execution.quantity,
    lastEntryMargin: finite(metadata.marginUsed) ? Number(metadata.marginUsed) : undefined,
    lastPositionFraction: execution.positionFraction,
    lastStopPrice: finite(metadata.stopPrice)
      ? Number(metadata.stopPrice)
      : request.structuralStopPrice,
    lastTakeProfitRoe: undefined,
    lastTrailingActivationRoe: undefined,
    lastTrailingCallbackRoe: undefined,
    lastMaxHoldMs: undefined,
    bracketsAttached: true,
    lastBracketStatus: 'OK',
    breakEvenArmed: false,
    breakEvenExecuted: false,
    peakRoe: 0,
    lowestRoe: 0,
    lastPeakPrice: execution.entryPrice,
    microBurstStructuralStopPrice: request.structuralStopPrice,
    microBurstDestinationPrice: request.destinationPrice,
    microBurstPeakPrice: execution.entryPrice,
    microBurstTroughPrice: execution.entryPrice,
    microBurstExitState: undefined,
    microBurstPnlUnverified: false,
    microBurstPnlUnverifiedAt: undefined,
  });
  try {
    if (!symbolState.flush) throw new Error('MICRO_ENTRY_STATE_FLUSH_REQUIRED');
    await symbolState.flush();
  } catch (error) {
    symbolState.set({ microBurstPnlUnverified: true, microBurstPnlUnverifiedAt: Date.now() });
    throw error;
  }
}

export async function logMicroTradeOpen(
  historyLogger: Pick<TradeHistoryLogger, 'logTradeOpen'>,
  identity: StrategyIdentity,
  request: MicroBurstLiveEntryRequest,
  execution: OpenedExecution,
  tradeId: string,
): Promise<void> {
  const metadata = execution.metadata as Record<string, unknown>;
  await historyLogger.logTradeOpen({
    ...VERIFIED_BOT_TRADE_OWNERSHIP,
    trade_id: tradeId,
    portfolio_session_id: getPortfolioSessionId(),
    symbol: request.symbol,
    strategy: 'MICRO_BURST',
    strategy_version: identity.strategyVersion,
    strategy_hash: identity.strategyHash,
    config_hash: identity.configHash,
    code_commit_sha: identity.codeCommitSha,
    mode: 'MICRO_BURST_LIVE',
    side: request.side,
    opened_at: new Date(execution.openedAt).toISOString(),
    entry_price: execution.entryPrice,
    quantity: execution.quantity,
    leverage: execution.leverage,
    position_fraction: execution.positionFraction,
    margin_estimated: finite(metadata.marginUsed) ? Number(metadata.marginUsed) : undefined,
    notional_estimated: execution.entryPrice * execution.quantity,
    sl_price: finite(metadata.stopPrice) ? Number(metadata.stopPrice) : request.structuralStopPrice,
    brackets_confirmed: true,
    status: 'OPEN',
    metadata: {
      intelligentExit: true,
      trailingEnabled: false,
      destinationPrice: request.destinationPrice,
      decisionDiagnostics: request.diagnostics,
      riskSizing: metadata.contextualSizingEvidence
        ? (metadata.contextualSizingEvidence as { sizing?: unknown }).sizing
        : undefined,
    },
  });
}
