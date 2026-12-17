/**
 * Pure mappings from the YAML-shaped `BotConfig` to the shapes each runtime
 * component consumes. No I/O, no globals: call them at the composition root.
 */
import type { BotConfig, BotMode, MicroExitPolicyKey } from './schema';
import type { Secrets } from './secrets';
import type { ProtectionConfig } from '../positions/ProtectionConfig';
import { DEFAULT_GUARDIAN_CONFIG, type GuardianConfig } from '../positions/ProfitGuardian';
import type {
  MicroBurstRuntimeConfig,
  MicroBurstSymbolConfig,
} from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import type { MicroBurstConfig } from '../strategies/micro-burst/domain/MicroBurstTypes';
import {
  defaultMicroBurstConfig,
  validMicroBurstContextualConfig,
} from '../strategies/micro-burst/domain/MicroBurstTypes';
import {
  validMicroBurstContextualRiskPolicy,
  type MicroBurstContextualRiskPolicy,
} from '../strategies/micro-burst/domain/MicroBurstContextualRiskPolicy';

/** Shared entry risk limits (YAML `risk:`), camelCase for the runtime. */
export interface RiskConfig {
  perTradePct: number;
  maxLeverage: number;
  maxOpenPositions: number;
  maxConsecutiveLosses: number;
  maxTradesPerDay: number;
  minCooldownMs: number;
  dailyLossStopPct: number;
  maxLiquidityStress: number;
  requireBrackets: boolean;
  feeReserveBps: number;
  stopStressBps: number;
}

export function riskConfig(config: BotConfig): RiskConfig {
  const risk = config.risk;
  return {
    perTradePct: risk.per_trade_pct,
    maxLeverage: risk.max_leverage,
    maxOpenPositions: risk.max_open_positions,
    maxConsecutiveLosses: risk.max_consecutive_losses,
    feeReserveBps: risk.fee_reserve_bps,
    stopStressBps: risk.stop_stress_bps,
    maxTradesPerDay: risk.max_trades_per_day,
    minCooldownMs: risk.min_cooldown_ms,
    dailyLossStopPct: risk.daily_loss_stop_pct,
    maxLiquidityStress: risk.max_liquidity_stress,
    requireBrackets: risk.require_brackets,
  };
}

/** Bracket profile for positions not owned by micro-burst (YAML `protection:`). */
export function protectionConfig(config: BotConfig): ProtectionConfig {
  const p = config.protection;
  return {
    leverage: p.leverage,
    hardStopRoe: p.hard_stop_roe,
    tpRoe: p.tp_roe,
    maxHoldMs: p.max_hold_ms,
    beRoe: p.be_roe,
    trailingActivationRoe: p.trailing_activation_roe,
    trailingCallbackRoe: p.trailing_callback_roe,
  };
}

/** Break-even / trailing settings for non-micro positions, derived from `protection:`. */
export function guardianConfig(config: BotConfig): GuardianConfig {
  const p = config.protection;
  return {
    ...DEFAULT_GUARDIAN_CONFIG,
    beTriggerRoe: p.be_roe,
    beOffsetPct: 0.003, // 0.3% offset covers round-trip fees
    trailingDev: p.trailing_step,
    trailingActivationRoe: p.trailing_activation_roe,
    trailingCallbackRoe: p.trailing_callback_roe,
    useAtrTrailing: true,
    atrMultiplier: 1.5,
  };
}

const EXIT_POLICY_FIELD: Record<MicroExitPolicyKey, keyof MicroBurstConfig> = {
  exit_proof_window_ms: 'exitProofWindowMs',
  exit_min_proof_excursion_bps: 'exitMinProofExcursionBps',
  exit_proof_extension_ms: 'exitProofExtensionMs',
  exit_immediate_adverse_bps: 'exitImmediateAdverseBps',
  exit_immediate_adverse_risk_fraction: 'exitImmediateAdverseRiskFraction',
  exit_immediate_adverse_max_bps: 'exitImmediateAdverseMaxBps',
  exit_max_hold_ms: 'exitMaxHoldMs',
  exit_max_hold_extension_ms: 'exitMaxHoldExtensionMs',
  exit_estimated_round_trip_cost_bps: 'exitEstimatedRoundTripCostBps',
  exit_cost_cover_buffer_bps: 'exitCostCoverBufferBps',
  exit_break_even_activation_bps: 'exitBreakEvenActivationBps',
  exit_intelligence_min_hold_ms: 'exitIntelligenceMinHoldMs',
  exit_intelligence_confirmation_ms: 'exitIntelligenceConfirmationMs',
  exit_intelligence_max_observation_gap_ms: 'exitIntelligenceMaxObservationGapMs',
  exit_intelligence_min_evidence_families: 'exitIntelligenceMinEvidenceFamilies',
  exit_intelligence_score_threshold: 'exitIntelligenceScoreThreshold',
  exit_continuation_support_threshold: 'exitContinuationSupportThreshold',
  exit_intelligence_exit_pressure_threshold: 'exitIntelligenceExitPressureThreshold',
  exit_winner_exit_pressure_threshold: 'exitWinnerExitPressureThreshold',
  exit_momentum_reversal_bps: 'exitMomentumReversalBps',
  exit_flow_reversal_ratio: 'exitFlowReversalRatio',
  exit_flow_min_trades: 'exitFlowMinTrades',
  exit_book_reversal_imbalance: 'exitBookReversalImbalance',
  exit_book_reversal_slope: 'exitBookReversalSlope',
  exit_structural_exhaustion_progress: 'exitStructuralExhaustionProgress',
  exit_structural_lock_progress: 'exitStructuralLockProgress',
  exit_protection_min_distance_bps: 'exitProtectionMinDistanceBps',
};

const MODE_RANK: Readonly<Record<BotMode, number>> = { off: 0, shadow: 1, live: 2 };

/**
 * Effective mode of a strategy: `bot.mode` is a ceiling (off < shadow < live) and the
 * strategy's own `mode` can only lower it. Omitted strategy mode = `bot.mode`.
 */
export function cappedStrategyMode(botMode: BotMode, strategyMode: BotMode | undefined): BotMode {
  if (strategyMode === undefined) return botMode;
  return MODE_RANK[strategyMode] < MODE_RANK[botMode] ? strategyMode : botMode;
}

/** Live (real-order) settings of the trend-ensemble book; only used when `mode` is `live`. */
export interface TrendLiveSettings {
  readonly capitalUsdt: number;
  readonly orderType: 'market' | 'limit_ioc';
  readonly limitIocMaxBps: number;
  readonly maxOrderNotionalUsdt: number;
  readonly sliceIntervalMs: number;
  readonly leverage: number;
  readonly maxSymbolWeight: number;
  /** 0 = emergency stops off. */
  readonly emergencyStopVolMultiple: number;
  readonly minLiquidationDistancePct: number;
  readonly maxRebalancePasses: number;
  readonly unknownOrderGraceMs: number;
  readonly monitorIntervalMs: number;
  /** Kill switch: drawdown from peak of the allocated capital (`risk.portfolio`). */
  readonly maxDrawdownPct: number;
  /** Loss since the UTC day start that blocks increases (`risk.portfolio`). */
  readonly dailyLossStopPct: number;
  /** Testnet only (schema): live cycle period instead of daily; 0 = daily. */
  readonly testRebalanceEveryMs: number;
  readonly testFlipTargetsEveryCycle: boolean;
}

/** Trend-ensemble settings (`strategies.trend_ensemble`, capped by `bot.mode`). */
export interface TrendEnsembleSettings {
  /** Effective mode: `off` when either `bot.mode` or the strategy says off; live needs both. */
  readonly mode: BotMode;
  readonly configuredMode: BotMode;
  readonly environment: BotConfig['bot']['environment'];
  readonly paperEquityUsdt: number;
  readonly rebalanceDelayMs: number;
  readonly symbols: readonly string[];
  readonly live: TrendLiveSettings;
}

export function trendEnsembleSettings(config: BotConfig): TrendEnsembleSettings {
  const trend = config.strategies.trend_ensemble;
  let mode = cappedStrategyMode(config.bot.mode, trend.mode);
  // Defence in depth (the schema already refuses it): never live outside testnet.
  if (mode === 'live' && config.bot.environment !== 'testnet') mode = 'shadow';
  return Object.freeze({
    mode,
    configuredMode: trend.mode,
    environment: config.bot.environment,
    paperEquityUsdt: trend.paper_equity_usdt,
    rebalanceDelayMs: trend.rebalance_delay_ms,
    symbols: Object.freeze([...trend.symbols]),
    live: Object.freeze({
      capitalUsdt: trend.live_capital_usdt,
      orderType: trend.order_type,
      limitIocMaxBps: trend.limit_ioc_max_bps,
      maxOrderNotionalUsdt: trend.max_order_notional_usdt,
      sliceIntervalMs: trend.slice_interval_ms,
      leverage: trend.leverage,
      maxSymbolWeight: trend.max_symbol_weight,
      emergencyStopVolMultiple: trend.emergency_stop_vol_multiple,
      minLiquidationDistancePct: trend.min_liquidation_distance_pct,
      maxRebalancePasses: trend.max_rebalance_passes,
      unknownOrderGraceMs: trend.unknown_order_grace_ms,
      monitorIntervalMs: trend.monitor_interval_ms,
      maxDrawdownPct: config.risk.portfolio.max_drawdown_pct,
      dailyLossStopPct: config.risk.portfolio.daily_loss_stop_pct,
      testRebalanceEveryMs: trend.test_rebalance_every_ms,
      testFlipTargetsEveryCycle: trend.test_flip_targets_every_cycle,
    }),
  });
}

/** Funding-xs settings (`strategies.funding_xs`, capped by `bot.mode`; shadow at most). */
export interface FundingXsSettings {
  /** Effective mode: never live (no live executor exists for this strategy). */
  readonly mode: 'off' | 'shadow';
  readonly configuredMode: 'off' | 'shadow';
  readonly paperEquityUsdt: number;
  readonly rebalanceDelayMs: number;
  readonly symbols: readonly string[];
}

export function fundingXsSettings(config: BotConfig): FundingXsSettings {
  const xs = config.strategies.funding_xs;
  const capped = cappedStrategyMode(config.bot.mode, xs.mode);
  return Object.freeze({
    mode: capped === 'off' ? 'off' : 'shadow',
    configuredMode: xs.mode,
    paperEquityUsdt: xs.paper_equity_usdt,
    rebalanceDelayMs: xs.rebalance_delay_ms,
    symbols: Object.freeze([...xs.symbols]),
  });
}

/**
 * Derived combination of the two paper books (`strategies.combo_trend_funding`). Effective
 * only when `bot.mode` allows it and both sleeves run (the schema requires them).
 */
export interface ComboTrendFundingSettings {
  readonly mode: 'off' | 'shadow';
  readonly configuredMode: 'off' | 'shadow';
  readonly paperEquityUsdt: number;
}

export function comboTrendFundingSettings(config: BotConfig): ComboTrendFundingSettings {
  const combo = config.strategies.combo_trend_funding;
  const sleevesRun =
    trendEnsembleSettings(config).mode !== 'off' && fundingXsSettings(config).mode !== 'off';
  const capped = cappedStrategyMode(config.bot.mode, combo.mode);
  return Object.freeze({
    mode: capped !== 'off' && sleevesRun ? 'shadow' : 'off',
    configuredMode: combo.mode,
    paperEquityUsdt: combo.paper_equity_usdt,
  });
}

/**
 * Micro-burst runtime config. `bot.mode` is the ceiling and `strategies.micro_burst.mode`
 * (optional) can lower it;
 * micro-burst trades every universe symbol unless a symbol override disables it.
 * Throws when the strategy's own validators reject the combination.
 */
export function microBurstRuntimeConfig(config: BotConfig): MicroBurstRuntimeConfig {
  const micro = config.strategies.micro_burst;
  const exitPolicy: Partial<MicroBurstConfig> = { contextualPolicyVersion: 'MICRO' };
  for (const [yamlKey, field] of Object.entries(EXIT_POLICY_FIELD) as [
    MicroExitPolicyKey,
    keyof MicroBurstConfig,
  ][]) {
    const value = micro.exit_policy[yamlKey];
    if (value !== undefined) (exitPolicy as Record<string, unknown>)[field] = value;
  }
  if (!validMicroBurstContextualConfig({ ...defaultMicroBurstConfig(), ...exitPolicy }))
    throw new Error('MICRO_CONTEXTUAL_POLICY_CONFIG_INVALID');

  const r = config.risk;
  const contextualRisk: MicroBurstContextualRiskPolicy = {
    sizingMode: 'RISK_PER_TRADE',
    perTradePct: r.per_trade_pct,
    maxLeverage: r.max_leverage,
    maxConsecutiveNetLosses: r.max_consecutive_losses,
    resetMode: 'OPERATOR',
    feeReserveBps: r.fee_reserve_bps,
    stopStressBps: r.stop_stress_bps,
  };
  if (
    !validMicroBurstContextualRiskPolicy(contextualRisk) ||
    contextualRisk.feeReserveBps <
      (exitPolicy.exitEstimatedRoundTripCostBps ??
        defaultMicroBurstConfig().exitEstimatedRoundTripCostBps)
  )
    throw new Error('MICRO_CONTEXTUAL_RISK_CONFIG_INVALID');

  const symbols: Record<string, MicroBurstSymbolConfig> = {};
  for (const name of config.universe.symbols) {
    const override = micro.symbol_overrides[name];
    symbols[name] = {
      enabled: override?.enabled ?? true,
      ...(override?.btc_conflict_threshold_bps !== undefined
        ? { btcConflictThresholdBps: override.btc_conflict_threshold_bps }
        : {}),
    };
  }

  const pv = micro.prospective_validation;
  const archive = micro.market_archive;
  const mode = cappedStrategyMode(config.bot.mode, micro.mode);
  return {
    enabled: mode !== 'off',
    mode: mode === 'live' ? 'LIVE' : mode === 'shadow' ? 'SHADOW' : 'OFF',
    entryPolicy: 'MICRO',
    symbols,
    exitPolicy,
    contextualRisk,
    prospectiveValidation: {
      enabled: pv.enabled,
      cohortId: pv.cohort_id,
    },
    marketArchive: {
      enabled: archive.enabled,
      rootDir: archive.root_dir,
      sqlitePath: archive.sqlite_path,
      bookCheckpointIntervalMs: archive.book_checkpoint_interval_ms,
      compression: archive.compression,
      maxActiveSegmentRecords: archive.max_active_segment_records,
      maxActiveSegmentBytes: archive.max_active_segment_bytes,
      maxActiveSegmentDurationMs: archive.max_active_segment_duration_ms,
      durabilityFlushIntervalMs: archive.durability_flush_interval_ms,
    },
  };
}

/** Everything the Binance adapter needs to talk to one venue. */
export interface BinanceConnection {
  readonly environment: 'testnet' | 'mainnet';
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly restBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly recvWindowMs: number;
  /** Shared cross-process rate-limit database; default is a file in the OS temp dir. */
  readonly rateLimitDbPath?: string;
}

export const BINANCE_ENDPOINTS = {
  testnet: { rest: 'https://testnet.binancefuture.com', ws: 'wss://fstream.binancefuture.com/ws' },
  mainnet: { rest: 'https://fapi.binance.com', ws: 'wss://fstream.binance.com/ws' },
} as const;

export function binanceConnection(config: BotConfig, secrets: Secrets): BinanceConnection {
  const environment = config.bot.environment;
  const credentials = secrets.binance[environment];
  return Object.freeze({
    environment,
    apiKey: credentials.apiKey,
    apiSecret: credentials.apiSecret,
    restBaseUrl: BINANCE_ENDPOINTS[environment].rest,
    wsBaseUrl: BINANCE_ENDPOINTS[environment].ws,
    recvWindowMs: config.execution.recv_window_ms,
  });
}

/** Keyless connection for read-only tooling (public market data only). */
export function publicBinanceConnection(
  environment: 'testnet' | 'mainnet' = 'mainnet',
  rateLimitDbPath?: string,
): BinanceConnection {
  return Object.freeze({
    environment,
    apiKey: '',
    apiSecret: '',
    restBaseUrl: BINANCE_ENDPOINTS[environment].rest,
    wsBaseUrl: BINANCE_ENDPOINTS[environment].ws,
    recvWindowMs: 20_000,
    ...(rateLimitDbPath ? { rateLimitDbPath } : {}),
  });
}

/** `observability.decision_blackbox`, camel-cased for the composition root. */
export interface DecisionBlackBoxSettings {
  readonly mode: 'off' | 'actionable' | 'sampled' | 'full';
  readonly holdSampleRate: number;
  readonly fullReplayFor: readonly BotConfig['observability']['decision_blackbox']['full_replay_for'][number][];
  readonly retentionDays: number;
  readonly maxTotalBytes: number;
  readonly retentionCheckIntervalMs: number;
  readonly summaryIntervalMs: number;
}

export function decisionBlackBoxSettings(config: BotConfig): DecisionBlackBoxSettings {
  const section = config.observability.decision_blackbox;
  return Object.freeze({
    mode: section.mode,
    holdSampleRate: section.hold_sample_rate,
    fullReplayFor: Object.freeze([...section.full_replay_for]),
    retentionDays: section.retention_days,
    maxTotalBytes: section.max_total_mb * 1024 * 1024,
    retentionCheckIntervalMs: section.retention_check_interval_ms,
    summaryIntervalMs: section.summary_interval_ms,
  });
}
