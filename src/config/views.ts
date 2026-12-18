/**
 * Pure mappings from the YAML-shaped `BotConfig` to the shapes each runtime
 * component consumes. No I/O, no globals: call them at the composition root.
 */
import type { BotConfig, BotMode } from './schema';
import type { Secrets } from './secrets';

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

/** Everything the Binance adapter needs to talk to one venue. */
export interface BinanceConnection {
  readonly environment: 'testnet' | 'mainnet';
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly restBaseUrl: string;
  readonly recvWindowMs: number;
  /** Shared cross-process rate-limit database; default is a file in the OS temp dir. */
  readonly rateLimitDbPath?: string;
}

export const BINANCE_ENDPOINTS = {
  testnet: { rest: 'https://testnet.binancefuture.com' },
  mainnet: { rest: 'https://fapi.binance.com' },
} as const;

export function binanceConnection(config: BotConfig, secrets: Secrets): BinanceConnection {
  const environment = config.bot.environment;
  const credentials = secrets.binance[environment];
  return Object.freeze({
    environment,
    apiKey: credentials.apiKey,
    apiSecret: credentials.apiSecret,
    restBaseUrl: BINANCE_ENDPOINTS[environment].rest,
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
    recvWindowMs: 20_000,
    ...(rateLimitDbPath ? { rateLimitDbPath } : {}),
  });
}
