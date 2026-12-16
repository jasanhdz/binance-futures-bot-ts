/**
 * Test helpers for the live micro-burst execution path: a real frozen policy,
 * a valid micro intent and an evidence-backed sizing stub that satisfies
 * OrderExecutionService's checks (no exchange or network involved).
 */
import type { StrategyExecutionIntent } from '../strategies/StrategyExecution';
import type { MicroBurstLiveSizingResult } from '../strategies/micro-burst/application/MicroBurstLiveSizing';
import { createMicroBurstIdentity } from '../strategies/micro-burst/domain/MicroBurstIdentity';
import { createMicroBurstTradePolicy } from '../strategies/micro-burst/domain/MicroBurstTradePolicy';
import { createMicroBurstExecutionIntent } from '../strategies/micro-burst/domain/MicroBurstExecutionIntentFactory';
import { MICRO_RISK_SIZED_POSITION_FRACTION } from '../strategies/micro-burst/domain/MicroBurstContextualRiskPolicy';

export const MICRO_TEST_RISK = {
  sizingMode: 'RISK_PER_TRADE' as const,
  perTradePct: 0.005,
  maxLeverage: 30,
  maxConsecutiveNetLosses: 3,
  resetMode: 'SIGNED_OPERATOR' as const,
  feeReserveBps: 14,
  stopStressBps: 10,
};

export function microTestIdentity() {
  return createMicroBurstIdentity('b'.repeat(40), 'a'.repeat(64));
}

export function microTestIntent(
  overrides: Partial<{
    symbol: string;
    side: 'LONG' | 'SHORT';
    leverage: number;
    stopPrice: number;
    targetPrice: number;
    requestedAt: number;
    tradeId: string;
    episode: string;
  }> = {},
): StrategyExecutionIntent {
  const identity = microTestIdentity();
  const side = overrides.side ?? 'LONG';
  const requestedAt = overrides.requestedAt ?? Date.now();
  return createMicroBurstExecutionIntent({
    identity,
    contextualPolicy: createMicroBurstTradePolicy(identity, MICRO_TEST_RISK),
    symbol: overrides.symbol ?? 'ETHUSDT',
    side,
    leverage: overrides.leverage ?? 20,
    positionFraction: MICRO_RISK_SIZED_POSITION_FRACTION,
    stopInvalidationPrice: overrides.stopPrice ?? (side === 'LONG' ? 99 : 101),
    targetPrice: overrides.targetPrice ?? (side === 'LONG' ? 102 : 98),
    requestedAt,
    signalSnapshotAtMs: requestedAt,
    tradeId: overrides.tradeId ?? 'MICRO-BURST-ETHUSDT-TEST',
    episodeId: `MB-EP-${(overrides.episode ?? 'a').repeat(24).slice(0, 24)}`,
  });
}

/** Sizing result that passes OrderExecutionService's evidence checks for `quantity`. */
export function microTestSizing(
  intent: StrategyExecutionIntent,
  quantity: number,
  options: { availableWallet?: number; observedAtMs?: () => number } = {},
): MicroBurstLiveSizingResult {
  const policy = intent.metadata.contextualPolicy as { digest: string };
  const observedAtMs = (options.observedAtMs ?? Date.now)();
  const price = 100;
  return {
    valid: true,
    quantity,
    notional: quantity * price,
    marginRequired: (quantity * price) / intent.leverage,
    contextualEvidence: {
      schemaVersion: 1,
      policyDigest: policy.digest,
      symbol: intent.symbol,
      side: intent.side,
      quantity,
      validatedAtMs: observedAtMs,
      account: {
        source: 'BINANCE_ISOLATED_USDT_TIERS_V1',
        observedAtMs,
        availableWallet: options.availableWallet ?? 1_000,
        equity: options.availableWallet ?? 1_000,
        takerFeeRate: 0.0005,
        liquidationFeeRate: 0.005,
        leverage: intent.leverage,
        positionSide: 'BOTH',
        marginType: 'ISOLATED',
        brackets: [
          {
            notionalFloor: 0,
            notionalCap: 50_000,
            initialLeverage: 50,
            maintMarginRatio: 0.004,
            cum: 0,
          },
        ],
      },
      book: {
        status: 'HEALTHY',
        observedAtMs,
        askDepth: [{ price: price + 0.01, qty: 100 }],
        bidDepth: [{ price: price - 0.01, qty: 100 }],
      } as never,
      liquidationPrice: intent.side === 'LONG' ? 80 : 120,
      residualCostBps: 10,
      feeReserveBps: 14,
      sizing: {
        riskBudget: 5,
        expectedLossAtStop: 5,
        targetNotional: quantity * price,
        cappedByMargin: false,
        leverage: intent.leverage,
      },
    },
  };
}
