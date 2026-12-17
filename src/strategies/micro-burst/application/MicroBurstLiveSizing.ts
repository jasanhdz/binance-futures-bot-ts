import type { TradingExchangePort, SymbolFilters } from '../../../exchange/Exchange';
import type { StrategyExecutionIntent } from '../../StrategyExecution';
import { roundQuantityDown, type MarginBudgetSizingResult } from '../../../risk/SizingEngine';
import { sizePosition, type PositionSizingResult } from '../../../risk/PositionSizing';
import { isMicroBurstTradePolicy } from '../domain/MicroBurstTradePolicy';
import { microBurstIntentWithinRiskPolicy } from '../domain/MicroBurstContextualRiskPolicy';
import { validateMicroBurstEntryMarket } from '../domain/MicroBurstEntryMarketGuard';
import type { OrderBookSnapshot } from '../domain/MicroBurstTypes';

export interface MicroBurstLiveSizingResult extends MarginBudgetSizingResult {
  contextualEvidence?: {
    schemaVersion: 1;
    policyDigest: string;
    symbol: string;
    side: 'LONG' | 'SHORT';
    quantity: number;
    validatedAtMs: number;
    account: NonNullable<
      Awaited<ReturnType<NonNullable<TradingExchangePort['readMicroBurstEntryRisk']>>>
    >;
    book: OrderBookSnapshot;
    liquidationPrice: number;
    residualCostBps: number;
    feeReserveBps: number;
    sizing: Pick<
      PositionSizingResult,
      'riskBudget' | 'expectedLossAtStop' | 'targetNotional' | 'cappedByMargin' | 'leverage'
    >;
  };
}

/**
 * Final, evidence-backed size of a live micro entry. Runs after isolated
 * margin/leverage are set on the exchange, with the account tiers, fees and the
 * executable book read now. Sizing is risk-based (risk/PositionSizing.ts) at
 * exactly `intent.leverage`: the notional shrinks if the balance moved.
 */
export async function sizeMicroBurstLiveEntry(
  exchange: TradingExchangePort,
  intent: StrategyExecutionIntent,
  filters: SymbolFilters,
  readBook: () => OrderBookSnapshot | undefined,
  /** Exchange clock: `observedAtMs` of the risk evidence is server time. */
  now: () => number = () => exchange.exchangeNow?.() ?? Date.now(),
): Promise<MicroBurstLiveSizingResult> {
  const fail = (reason: string): MarginBudgetSizingResult => ({
    valid: false,
    reason,
    quantity: 0,
    notional: 0,
    marginRequired: 0,
  });
  const policy = intent.metadata.contextualPolicy;
  if (
    !isMicroBurstTradePolicy(policy, intent.identity) ||
    !microBurstIntentWithinRiskPolicy(intent, policy.risk)
  )
    return fail('MICRO_SIZING_POLICY_UNVERIFIED');
  const evidence = await exchange.readMicroBurstEntryRisk?.(intent.symbol, intent.leverage);
  const observedAt = now();
  if (!evidence) return fail('MICRO_RISK_EVIDENCE_MISSING');
  if (
    evidence.source !== 'BINANCE_ISOLATED_USDT_TIERS_V1' ||
    evidence.marginType !== 'ISOLATED' ||
    evidence.positionSide !== 'BOTH' ||
    evidence.leverage !== intent.leverage
  )
    return fail('MICRO_RISK_EVIDENCE_INCOMPATIBLE');
  if (!Number.isFinite(evidence.availableWallet)) return fail('MICRO_RISK_EVIDENCE_INVALID_WALLET');
  if (evidence.availableWallet <= 0) return fail('MICRO_INSUFFICIENT_MARGIN');
  const equity = evidence.equity ?? evidence.availableWallet;
  if (!Number.isFinite(equity) || equity <= 0) return fail('MICRO_RISK_EVIDENCE_INVALID_WALLET');
  if (!Number.isFinite(observedAt) || !Number.isFinite(evidence.observedAtMs))
    return fail('MICRO_RISK_EVIDENCE_INVALID_TIMESTAMP');
  if (evidence.observedAtMs > observedAt) return fail('MICRO_RISK_EVIDENCE_IN_FUTURE');
  if (observedAt - evidence.observedAtMs > policy.config.exitIntelligenceMaxObservationGapMs)
    return fail('MICRO_RISK_EVIDENCE_EXPIRED');
  const book = readBook();
  const depth = intent.side === 'LONG' ? book?.askDepth : book?.bidDepth;
  if (!book || !depth?.length) return fail('MICRO_EXECUTABLE_DEPTH_INSUFFICIENT');
  const feeBps = evidence.takerFeeRate * 20_000;
  const residualCostBps = Math.max(feeBps, policy.config.exitEstimatedRoundTripCostBps);
  if (
    !Number.isFinite(feeBps) ||
    feeBps < 0 ||
    !Number.isFinite(evidence.liquidationFeeRate) ||
    evidence.liquidationFeeRate < 0 ||
    policy.risk.feeReserveBps < residualCostBps
  )
    return fail('MICRO_ACTUAL_FEES_EXCEED_RESERVE');

  // Conservative entry: the worst visible price we may sweep; quantity capped by visible depth.
  const sign = intent.side === 'LONG' ? 1 : -1;
  let visibleQuantity = 0;
  let worstPrice = depth[0].price;
  for (const level of depth) {
    if (
      ![level.price, level.qty].every(Number.isFinite) ||
      level.price <= 0 ||
      level.qty < 0 ||
      sign * (level.price - worstPrice) < 0
    )
      return fail('MICRO_EXECUTABLE_DEPTH_INVALID');
    visibleQuantity += level.qty;
    worstPrice = level.price;
  }
  const stopPrice = intent.structuralStopPrice ?? NaN;
  const sizingInput = {
    side: intent.side,
    equity,
    availableBalance: evidence.availableWallet,
    entryPrice: worstPrice,
    stopPrice,
    perTradePct: policy.risk.perTradePct,
    roundTripFeeFraction: policy.risk.feeReserveBps / 10_000,
    stopStressFraction: policy.risk.stopStressBps / 10_000,
    maxLeverage: policy.risk.maxLeverage,
    exchangeMaxLeverage: evidence.brackets[0]?.initialLeverage,
    fixedLeverage: intent.leverage,
    stepSize: filters.stepSize,
    minNotional: filters.minNotional,
    maxNotional: filters.notionalCap,
    maxQuantity: visibleQuantity,
  };
  const draft = sizePosition(sizingInput);
  if (!draft.valid) return fail(`MICRO_SIZING_${draft.reason}`);
  if (draft.leverage !== intent.leverage) return fail('MICRO_LEVERAGE_NOT_APPROVED');

  // Maintenance rate from the account tiers covering the (liquidation-stressed) notional.
  const stressNotional = draft.notional * (1 + 1 / intent.leverage);
  let covered = 0;
  let maintenance = 0;
  for (const tier of evidence.brackets) {
    if (
      ![
        tier.notionalFloor,
        tier.notionalCap,
        tier.maintMarginRatio,
        tier.initialLeverage,
        tier.cum,
      ].every(Number.isFinite) ||
      tier.notionalFloor !== covered ||
      tier.notionalCap <= covered ||
      tier.maintMarginRatio < 0 ||
      tier.cum < 0 ||
      tier.initialLeverage < intent.leverage
    )
      return fail('MICRO_TIER_COVERAGE_UNVERIFIED');
    maintenance = Math.max(maintenance, tier.maintMarginRatio);
    covered = tier.notionalCap;
    if (covered >= stressNotional) break;
  }
  const rate = maintenance + evidence.liquidationFeeRate + evidence.takerFeeRate;
  if (covered < stressNotional || !Number.isFinite(rate) || rate < 0 || rate >= 1 / intent.leverage)
    return fail('MICRO_TIER_MARGIN_UNSAFE');

  const sized = sizePosition({ ...sizingInput, maintenanceMarginRate: rate });
  if (!sized.valid || sized.liquidationPrice === undefined)
    return fail(`MICRO_SIZING_${sized.reason ?? 'LIQUIDATION_UNKNOWN'}`);
  const quantity = roundQuantityDown(sized.quantity, filters);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity * worstPrice < filters.minNotional)
    return fail('MICRO_SIZING_BELOW_MIN_NOTIONAL');
  const notional = quantity * worstPrice;
  const denial = validateMicroBurstEntryMarket(intent, quantity, book, observedAt, {
    ...policy.config,
    exitEstimatedRoundTripCostBps: residualCostBps,
  });
  if (denial) return fail(denial);
  return {
    valid: true,
    quantity,
    notional,
    marginRequired: notional / intent.leverage,
    maxLoss: notional * (sized.expectedLossAtStop / sized.notional),
    contextualEvidence: {
      schemaVersion: 1,
      policyDigest: policy.digest,
      symbol: intent.symbol,
      side: intent.side,
      quantity,
      validatedAtMs: observedAt,
      account: structuredClone(evidence),
      book: structuredClone(book),
      liquidationPrice: sized.liquidationPrice,
      residualCostBps,
      feeReserveBps: policy.risk.feeReserveBps,
      sizing: {
        riskBudget: sized.riskBudget,
        expectedLossAtStop: sized.expectedLossAtStop,
        targetNotional: sized.targetNotional,
        cappedByMargin: sized.cappedByMargin,
        leverage: sized.leverage,
      },
    },
  };
}
