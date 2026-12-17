import type {
  LegacyStrategyId,
  StrategyFreezeState,
  StrategyId,
} from '../strategies/StrategyIdentity';

export type Side = 'LONG' | 'SHORT';

export type Candle = {
  openTime: number;
  timestamp: number; // Alias for openTime
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  buyVolume: number;
  closeTime: number;
};

export type BotMode = 'IDLE' | 'LONG_RIDE' | 'SHORT_RIDE';
export type TradeOwnershipStatus = 'VERIFIED' | 'TAINTED' | 'UNKNOWN';

export type BotState = {
  mode: BotMode;
  dailyRisk?: {
    dayKey: number;
    tradesToday: number;
    strategyTradesToday: Partial<Record<StrategyId, number>>;
    dailyStartBalance?: number | null;
  };
  lastSide?: Side;
  lastEntryPrice?: number;
  lastLeverage?: number;
  lastEntryAt?: number;
  peakRoe?: number;
  lastTPAt?: number;
  lastExitReason?: string;
  lastExitAt?: number;
  lowestRoe?: number;
  lastCheckAt?: number;
  lastAtrFetchedAt?: number;
  lastAtrValue?: number;

  bracketsArmedAt?: number;
  posSideMode?: 'BOTH' | 'LONG' | 'SHORT';

  lastEntryQty?: number;
  pyramidUnits?: number;
  lastPyramidPrice?: number;
  lastTrailStop?: number;
  bracketsAttached?: boolean;
  lastIntelliTpAt?: number;
  intelliTpState?: 'ride' | 'exit';

  lastTradeId?: string;
  lastStrategyName?: string;
  lastEntryWallet?: number;
  lastEntryMargin?: number;
  lastEntryUsedBalance?: number;
  lastEntryFilters?: Record<string, unknown>;
  lastCommissionEstimate?: number;
  lastOrderId?: string;
  marketOpenAmbiguous?: boolean;
  marketOpenClientOrderId?: string;
  /**
   * Legacy (read once and migrated at startup): stop-failure blocks now live in the
   * net-loss ledger (`micro_symbol_blocks`).
   */
  entryBlockedUntilMs?: number;
  entryBlockedReason?: string;
  /** Manual/external history remains economically unresolved after operational retirement. */
  historicalAccountingStatus?: 'UNRESOLVED' | 'VERIFIED';
  historicalResolution?: {
    kind: 'HISTORICAL_EXTERNAL_STATE_RETIRED_BY_OPERATOR';
    migrationId: string;
    authorizedAt: string;
    evidenceSha256: string;
    previousStateSha256: string;
  };
  /** Stable manual identity, retained across restarts and partial/multiple fills. */
  manualEpisodeId?: string;
  manualOrderIds?: string[];
  manualFillIds?: string[];
  /** Rebuilt from durable entry evidence; accounting/admission remain quarantined. */
  recoveredEntryMutationId?: string;
  /**
   * BOT is canonical. The retired-strategy owner literal ('AEGIS') remains
   * readable only for persisted legacy state; it is never written.
   */
  positionOwner?: 'BOT' | 'AEGIS' | 'EXTERNAL' | 'UNKNOWN';
  tradeOrigin?: 'BOT' | 'MANUAL_EXTERNAL' | 'UNKNOWN';
  ownershipStatus?: TradeOwnershipStatus;
  eligibleForBotMetrics?: boolean;
  metricsExclusionReason?: string | null;
  postExitSide?: Side;
  postExitPrice?: number;
  postExitAt?: number;
  postExitMin?: number;
  postExitMax?: number;
  postExitReady?: boolean;
  postExitCondition?: 'pullback' | 'breakout' | 'timeout';
  lowFundsActive?: boolean;
  lastMlProb?: number;
  lastMlThreshold?: number;

  // Ninja Protocol v2.0
  panicCounter?: number;
  lastEntryTime?: number;
  highestRatchetStop?: number;

  lastPeakPrice?: number;

  // Canonical strategy ownership. These fields are additive during migration.
  /** Retired ids (legacy persisted state) and the MICRO_BURST_V1 alias are read-only. */
  lastStrategy?: StrategyId | LegacyStrategyId | 'MICRO_BURST_V1';
  lastStrategyVersion?: string;
  lastStrategyHash?: string;
  lastConfigHash?: string;
  lastCodeCommitSha?: string;
  lastStrategyFreezeState?: StrategyFreezeState;

  // Micro Burst lifecycle state is persisted to preserve exit hysteresis after restart.
  microBurstStructuralStopPrice?: number;
  microBurstDestinationPrice?: number;
  microBurstPeakPrice?: number;
  microBurstTroughPrice?: number;
  microBurstExitState?: unknown;
  microBurstTradePolicy?: unknown;
  microBurstEpisodeId?: string;
  microBurstEntrySubmittedAtMs?: number;
  /** Exact durable close identity, retained until net accounting is verified. */
  microBurstSettlement?: import('../strategies/micro-burst/domain/MicroBurstSettlement').MicroBurstSettlementIdentity;
  microHistoricalClose?: import('../strategies/micro-burst/domain/MicroHistoricalClose').MicroHistoricalCloseProof;
  microBurstStopCloseOrderIds?: string[];
  /** The close was attributed from the account's fills (manual/external close). */
  microBurstExternalClose?: boolean;
  microBurstActiveStopKey?: string;
  microBurstStopMove?: {
    key: string;
    triggerPrice: number;
    policyDigest: string;
    retirementTargets?: import('../exchange/Exchange').CancelTarget[];
  };
  microBurstExitPolicyDigest?: string;
  /** Fail-closed quarantine until an operator reconciles an exact realized close PnL. */
  microBurstPnlUnverified?: boolean;
  microBurstPnlUnverifiedAt?: number;
  /** Protection uncertainty is separate from an ambiguous entry submission. */
  microProtectionBlocked?: boolean;
  /** Durable stop uncertainty, independent of the economic entry clock. */
  microStopUncertainty?: {
    tradeId: string;
    entryOrderId: string;
    clientOrderId: string;
    startedAt: number;
    deadlineAt: number;
    recoveryRequested: boolean;
  };
  /** Persisted before sending a replacement stop; never blindly resubmit after restart. */
  microStopSubmission?: {
    attemptedAt: number;
    stopPrice: number;
    tradeId?: string;
  };

  // Generic protective lifecycle metadata
  lastStopRoe?: number;
  lastBreakEvenRoe?: number;
  breakEvenArmed?: boolean;
  breakEvenExecuted?: boolean;
  lastBreakEvenStop?: number;
  lastBreakEvenAt?: number;
  lastStopPrice?: number;
  lastTakeProfitRoe?: number;
  lastTrailingActivationRoe?: number;
  lastTrailingCallbackRoe?: number;
  /** Frozen at entry; an open trade keeps its entry-time max-hold policy. */
  lastMaxHoldMs?: number;
  lastPositionFraction?: number;
  lastRequestedLeverage?: number;
  lastActualLeverage?: number;
  lastBracketStatus?: 'PENDING' | 'OK' | 'FAILED_CLOSED';
  lastManualSizeIncreaseAt?: number;
  lastManualSizeIncreaseQty?: number;
  lastManualSizeIncreasePreviousQty?: number;
  lastManualSizeIncreaseBracketMode?: 'CLOSE_POSITION' | 'REDUCE_ONLY_QTY';

  lastStopLossAt?: number;

  shadowPos?: ShadowPosition | null;
};

export interface ShadowPosition {
  active: boolean;
  symbol: string;
  side: Side;
  entryPrice: number;
  initialBalance: number;
  confidence: number;
  quantity: number;
  leverage: number;
  hardStopPrice: number;
  tpPrice: number;
  entryAt: number;
  peakPrice: number;
  lowestPrice: number;
  peakRoe: number;
}

type SignalCommon = {
  reason?: string;
  diagnostics?: Record<string, unknown>;
  confidence?: number;
  stopLoss?: number;
  takeProfit?: number;
  metadata?: Record<string, unknown>;
};

export type Signal =
  | ({ action: 'ENTER_LONG' } & SignalCommon)
  | ({ action: 'ENTER_SHORT' } & SignalCommon)
  | ({ action: 'EXIT' } & SignalCommon)
  | ({ action: 'IDLE' } & SignalCommon);

export type Trade = {
  side: 'LONG' | 'SHORT';
  entryIdx: number;
  entryTs: number;
  entryPx: number;
  exitIdx: number;
  exitTs: number;
  exitPx: number;
  exit: 'TP' | 'SL' | 'Timeout' | 'StrategyExit';
  barsHeld: number;
  pnlPct: number;
  mfePct: number;
  maePct: number;
  reason?: string;
  adx: number;
  longP: number;
  shortP: number;
  mlMargin: number;
  vRatio: number;
  bbUpper?: number;
  bbLower?: number;
  distTopPct?: number;
};
