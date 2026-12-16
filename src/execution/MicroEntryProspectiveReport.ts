import type { Logger } from '../observability/Logger';
import type { TradingExchangePort } from '../exchange/Exchange';
import type { StrategyIdentity } from '../strategies/StrategyIdentity';
import type { StrategyExecutionResult } from '../strategies/StrategyExecution';
import type { MicroBurstLiveEntryRequest } from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import type { MicroBurstProspectiveExitEventBus } from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitEventBus';
import type {
  ProspectiveExitIdentity,
  ProspectiveRealFill,
} from '../strategies/micro-burst/telemetry/MicroBurstProspectiveExitObserver';

/**
 * Research only: once a live entry is reconciled to its exact fills, hand them to
 * the prospective-exit observer. Never affects trading; failures are logged.
 */
export async function publishReconciledMicroEntry(
  deps: {
    exchange: TradingExchangePort;
    logger: Logger;
    identity: StrategyIdentity;
    bus?: MicroBurstProspectiveExitEventBus;
    enabled: boolean;
  },
  request: MicroBurstLiveEntryRequest,
  execution: Extract<StrategyExecutionResult, { status: 'OPENED' }>,
): Promise<void> {
  const { bus, exchange } = deps;
  const clientOrderId = execution.metadata.clientOrderId;
  if (
    !bus ||
    !deps.enabled ||
    typeof clientOrderId !== 'string' ||
    !exchange.readRecoverableEntryPosition
  )
    return;
  try {
    const reconciled = await exchange.readRecoverableEntryPosition(request.symbol, clientOrderId, {
      side: request.side,
      quantity: execution.quantity,
      notBeforeMs: request.requestedAt,
    });
    if (!reconciled || reconciled.orderId !== execution.orderId || reconciled.fillIds.length === 0)
      return;
    const fills = (await exchange.getRecentFills(request.symbol, request.requestedAt, 100))
      .filter((fill) => fill.orderId === reconciled.orderId)
      .filter((fill) => typeof fill.fillId === 'string' && reconciled.fillIds.includes(fill.fillId))
      .map<ProspectiveRealFill>((fill) => ({
        fillId: fill.fillId!,
        orderId: fill.orderId,
        eventAtMs: fill.time,
        receivedAtMs: Date.now(),
        price: fill.price,
        quantity: fill.qty,
        feeBps: null,
        fundingBps: null,
        role: 'ENTRY',
      }));
    if (fills.length !== reconciled.fillIds.length) return;
    const identity: ProspectiveExitIdentity = {
      entryId: execution.tradeId,
      symbol: reconciled.symbol,
      side: reconciled.side,
      enteredAtMs: reconciled.filledAt,
      quantity: reconciled.position.qtyAbs,
      entryPrice: reconciled.position.entryPrice,
      strategyVersion: deps.identity.strategyVersion,
      codeCommitSha: deps.identity.codeCommitSha,
      configHash: deps.identity.configHash ?? 'UNKNOWN',
      currentPolicyVersion: 'MICRO',
      candidatePolicyVersion: 'MICRO_OFFLINE_NO_TIME_CLOSE_V1',
      structuralInvalidationPrice: request.structuralStopPrice,
      destinationPrice: request.destinationPrice,
      leverage: execution.leverage,
    };
    bus.publishExecutedEntry(identity, fills);
  } catch (error) {
    deps.logger.warn('micro_burst_prospective_entry_reconciliation_failed', {
      symbol: request.symbol,
      tradeId: execution.tradeId,
      error: String(error),
    });
  }
}
