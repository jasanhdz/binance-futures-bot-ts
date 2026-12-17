/**
 * Bot configuration schema (the single source of truth for every trading and
 * operational decision).
 *
 * - The YAML file (default `config/testnet.yaml`, merged with its `extends` chain)
 *   is parsed against this schema.
 * - Every object is `.strict()`: an unknown or misspelled key is a startup
 *   error that names the exact path, instead of being silently ignored.
 * - Defaults live here, next to the field they describe. A missing section
 *   falls back to safe values (`environment: testnet`, `mode: shadow`): sections use
 *   zod 4 `.prefault({})`, so an omitted section is parsed and gets its field defaults.
 * - Secrets (API keys, Telegram token) never live here; see `secrets.ts`.
 *
 * YAML keys are snake_case. The parsed `BotConfig` keeps the same snake_case
 * shape so what you read in the file is exactly what the code reads.
 */
import { z } from 'zod';
import {
  DEFAULT_BOOK_MAX_LEVELS_PER_SIDE,
  MIN_BOOK_MAX_LEVELS_PER_SIDE,
} from '../market-data/MarketData';
import { U12 } from '../strategies/trend-ensemble/domain/TrendEnsembleDefinition';
import { FUNDING_XS_UNIVERSE } from '../strategies/funding-xs/domain/FundingXsDefinition';

const pct = (label: string) =>
  z
    .number({ error: `${label} must be a number` })
    .min(0, `${label} must be between 0 and 1`)
    .max(1, `${label} must be between 0 and 1`);
const positiveInt = () => z.number().int().positive();
const nonNegativeInt = () => z.number().int().min(0);

const SYMBOL_PATTERN = /^[A-Z0-9]{2,30}$/;
const symbol = z
  .string()
  .transform((value) => value.trim().toUpperCase())
  .refine((value) => SYMBOL_PATTERN.test(value), {
    message: 'symbols must look like BTCUSDT (letters and digits only)',
  });

// ─── bot ────────────────────────────────────────────────────────────────────
export const BotSectionSchema = z
  .object({
    /** Free-form label shown in logs and the startup banner. */
    name: z.string().min(1).default('berzerker'),
    /** Which Binance USDT-M venue to talk to. */
    environment: z.enum(['testnet', 'mainnet']).default('testnet'),
    /**
     * off    - no strategy evaluation, positions are still supervised.
     * shadow - evaluate and record decisions with live market data; never send orders.
     * live   - evaluate and send real orders.
     */
    mode: z.enum(['off', 'shadow', 'live']).default('shadow'),
  })
  .strict();

// ─── universe ───────────────────────────────────────────────────────────────
export const UniverseSchema = z
  .object({
    /** Symbols the runtime manages (market data, recovery, supervision, micro-burst). */
    symbols: z.array(symbol).min(1, 'universe.symbols must list at least one symbol'),
  })
  .strict();

// ─── risk ───────────────────────────────────────────────────────────────────
/**
 * Portfolio-level risk of the trend-ensemble live book, as fractions of its allocated
 * capital (`strategies.trend_ensemble.live_capital_usdt` + PnL since the book started).
 */
export const PortfolioRiskSchema = z
  .object({
    /** Kill switch: drawdown from the peak that flattens the book and halts it until `risk:reset`. */
    max_drawdown_pct: pct('risk.portfolio.max_drawdown_pct')
      .refine((v) => v > 0, 'risk.portfolio.max_drawdown_pct must be greater than 0')
      .default(0.25),
    /** Loss since the UTC day start that blocks every position increase until the next day. */
    daily_loss_stop_pct: pct('risk.portfolio.daily_loss_stop_pct')
      .refine((v) => v > 0, 'risk.portfolio.daily_loss_stop_pct must be greater than 0')
      .default(0.05),
  })
  .strict();

/**
 * Account-level risk. Every micro-burst entry is sized so that hitting its stop
 * loses about `per_trade_pct` of equity (fees and stop stress included); leverage
 * is the smallest that fits the available balance, never above `max_leverage`.
 * See src/risk/PositionSizing.ts.
 */
export const RiskSchema = z
  .object({
    /** Equity fraction lost if the stop is hit, incl. round-trip fees + stop stress (0.005 = 0.5%). */
    per_trade_pct: z
      .number()
      .gt(0, 'risk.per_trade_pct must be > 0')
      .max(0.05, 'risk.per_trade_pct must be <= 0.05 (5% per trade)')
      .default(0.005),
    /** Leverage ceiling. Sizing uses the smallest integer leverage that fits. */
    max_leverage: z.number().int().min(1).max(125).default(5),
    /** Positions open at the same time across all symbols (in-flight entries count). */
    max_open_positions: positiveInt().default(1),
    /** Same-day consecutive net losses that latch the halt until `npm run risk:reset`. */
    max_consecutive_losses: positiveInt().default(3),
    /** Block entries once verified daily PnL <= -pct of the day's start balance. */
    daily_loss_stop_pct: pct('risk.daily_loss_stop_pct')
      .refine((v) => v > 0, 'risk.daily_loss_stop_pct must be greater than 0')
      .default(0.03),
    /** Max entries per UTC day. */
    max_trades_per_day: positiveInt().default(20),
    /** Minimum time since the last exit before a new entry. */
    min_cooldown_ms: nonNegativeInt().default(900_000),
    /** Block entries above this liquidity-stress score (0..1). */
    max_liquidity_stress: pct('risk.max_liquidity_stress').default(0.7),
    /** Recovered/adopted positions must carry protective brackets. */
    require_brackets: z.boolean().default(true),
    /** Round-trip fee reserve in bps of notional (must cover exit_estimated_round_trip_cost_bps). */
    fee_reserve_bps: z.number().positive().default(14),
    /** Extra adverse slippage assumed at the stop, in bps of notional. */
    stop_stress_bps: z.number().min(0).default(10),
    /** Portfolio strategies (trend-ensemble live): limits on the allocated capital. */
    portfolio: PortfolioRiskSchema.prefault({}),
  })
  .strict();

// ─── strategies.micro_burst ─────────────────────────────────────────────────
export const MicroBurstSymbolOverrideSchema = z
  .object({
    /** Set false to keep a universe symbol supervised but not traded by micro-burst. */
    enabled: z.boolean().default(true),
    btc_conflict_threshold_bps: z.number().positive().optional(),
  })
  .strict();

/** Optional numeric overrides of the micro-burst exit policy defaults (see MicroBurstTypes). */
export const MICRO_EXIT_POLICY_KEYS = [
  'exit_proof_window_ms',
  'exit_min_proof_excursion_bps',
  'exit_proof_extension_ms',
  'exit_immediate_adverse_bps',
  'exit_immediate_adverse_risk_fraction',
  'exit_immediate_adverse_max_bps',
  'exit_max_hold_ms',
  'exit_max_hold_extension_ms',
  'exit_estimated_round_trip_cost_bps',
  'exit_cost_cover_buffer_bps',
  'exit_break_even_activation_bps',
  'exit_intelligence_min_hold_ms',
  'exit_intelligence_confirmation_ms',
  'exit_intelligence_max_observation_gap_ms',
  'exit_intelligence_min_evidence_families',
  'exit_intelligence_score_threshold',
  'exit_continuation_support_threshold',
  'exit_intelligence_exit_pressure_threshold',
  'exit_winner_exit_pressure_threshold',
  'exit_momentum_reversal_bps',
  'exit_flow_reversal_ratio',
  'exit_flow_min_trades',
  'exit_book_reversal_imbalance',
  'exit_book_reversal_slope',
  'exit_structural_exhaustion_progress',
  'exit_structural_lock_progress',
  'exit_protection_min_distance_bps',
] as const;
export type MicroExitPolicyKey = (typeof MICRO_EXIT_POLICY_KEYS)[number];

export const MicroBurstExitPolicySchema = z
  .object(
    Object.fromEntries(
      MICRO_EXIT_POLICY_KEYS.map((key) => [key, z.number().min(0).optional()]),
    ) as {
      [K in MicroExitPolicyKey]: z.ZodOptional<z.ZodNumber>;
    },
  )
  .strict();

export const MicroBurstProspectiveValidationSchema = z
  .object({
    enabled: z.boolean().default(false),
    cohort_id: z.string().min(1).optional(),
  })
  .strict();

export const MicroBurstMarketArchiveSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Relative paths resolve against runtime.data_dir. */
    root_dir: z.string().min(1).default('micro-burst/market-data'),
    sqlite_path: z.string().min(1).default('micro-burst/micro_burst_research.sqlite'),
    book_checkpoint_interval_ms: positiveInt().default(60_000),
    compression: z.literal('gzip').default('gzip'),
    max_active_segment_records: positiveInt().optional(),
    max_active_segment_bytes: positiveInt().optional(),
    max_active_segment_duration_ms: positiveInt().optional(),
    durability_flush_interval_ms: positiveInt().optional(),
  })
  .strict();

export const MicroBurstSchema = z
  .object({
    /**
     * Strategy switch under the `bot.mode` ceiling (off < shadow < live): the effective mode
     * is the lower of the two. Omitted = follow `bot.mode` (historical behaviour).
     */
    mode: z.enum(['off', 'shadow', 'live']).optional(),
    /** Per-symbol tweaks. Every universe symbol is traded unless overridden with enabled: false. */
    symbol_overrides: z.record(symbol, MicroBurstSymbolOverrideSchema).prefault({}),
    exit_policy: MicroBurstExitPolicySchema.prefault({}),
    prospective_validation: MicroBurstProspectiveValidationSchema.prefault({}),
    market_archive: MicroBurstMarketArchiveSchema.prefault({}),
  })
  .strict();

// ─── strategies.trend_ensemble ──────────────────────────────────────────────
/**
 * Frozen trend-following ensemble `ens-1d-LS` (H1): a paper portfolio that rebalances once a
 * day after the 00:00 UTC close, with public data (shadow), plus an optional real-order
 * executor (live) that is only allowed on TESTNET until the owner decides otherwise after
 * the shadow (docs/research/PROTOCOL.md stage 7). Its rules, sizing, leverage cap and band
 * are frozen in src/strategies/trend-ensemble/domain/TrendEnsembleDefinition.ts and are NOT
 * keys here (`.strict()` rejects them). See docs/strategies/trend-ensemble.md.
 */
/** U12 of the frozen candidate (single source: the strategy's domain definition). */
export const TREND_ENSEMBLE_FROZEN_UNIVERSE: readonly string[] = U12;

/** Why `mode: live` is refused outside testnet (shown by the schema and the composition). */
export const TREND_LIVE_MAINNET_REFUSAL =
  'strategies.trend_ensemble.mode: live requires owner decision after shadow; see docs/research/PROTOCOL.md stage 7 (only allowed with bot.environment: testnet)';

/** Keys that only exist to exercise the live cycle on testnet (rejected on mainnet). */
export const TREND_TESTNET_ONLY_KEYS = [
  'test_rebalance_every_ms',
  'test_flip_targets_every_cycle',
] as const;

export const TrendEnsembleSchema = z
  .object({
    /**
     * off    - not scheduled.
     * shadow - paper portfolio on real public data; never sends orders.
     * live   - shadow + real orders for `live_capital_usdt` (TESTNET only, see the root refine).
     * `bot.mode` is a ceiling: bot off -> off, bot shadow -> shadow.
     */
    mode: z
      .enum(['off', 'shadow', 'live'], {
        error: 'strategies.trend_ensemble.mode must be off, shadow or live (live: testnet only)',
      })
      .default('off'),
    /** Starting equity of the paper portfolio (USDT). Changing it needs a new state dir. */
    paper_equity_usdt: z.number().positive().default(10_000),
    /** Wait after the 00:00 UTC daily close before rebalancing (klines/funding published). */
    rebalance_delay_ms: z.number().int().min(30_000).max(21_600_000).default(120_000),
    /** Universe: the frozen U12 (or a subset of it, e.g. after a delisting). */
    symbols: z
      .array(symbol)
      .min(1, 'strategies.trend_ensemble.symbols must list at least one symbol')
      .default([...TREND_ENSEMBLE_FROZEN_UNIVERSE]),
    // ── live only (ignored in off/shadow) ──
    /** Capital explicitly allocated to the live book (USDT): target = weight x this. Never "the wallet". */
    live_capital_usdt: z.number().positive().default(1_000),
    /** market (default) or limit_ioc (limit at mid +/- limit_ioc_max_bps, immediate-or-cancel). */
    order_type: z.enum(['market', 'limit_ioc']).default('market'),
    /** limit_ioc only: worst price accepted, in bps from the mid. */
    limit_ioc_max_bps: z.number().positive().max(100).default(10),
    /** Orders larger than this notional (USDT) are sliced. */
    max_order_notional_usdt: z.number().min(10).default(5_000),
    /** Pause between two slices of the same leg. */
    slice_interval_ms: nonNegativeInt().max(600_000).default(2_000),
    /** Per-symbol ISOLATED leverage, set once. >= the frozen 2x gross cap, so margin <= capital. */
    leverage: z.number().int().min(2).max(3).default(2),
    /** Sanity cap on |target weight| per symbol (fraction of live_capital_usdt); clipped and logged. */
    max_symbol_weight: z.number().gt(0).max(2).default(1),
    /** Emergency reduce-only STOP_MARKET at this many daily vols from the mark (0 = off). */
    emergency_stop_vol_multiple: z.number().min(0).max(20).default(4),
    /** Alert when a position's liquidation price is closer than this fraction of the mark. */
    min_liquidation_distance_pct: pct('strategies.trend_ensemble.min_liquidation_distance_pct')
      .refine((v) => v > 0, 'strategies.trend_ensemble.min_liquidation_distance_pct must be > 0')
      .default(0.2),
    /** Plan/send/verify passes per rebalance (partial fills and expiries are retried). */
    max_rebalance_passes: positiveInt().max(10).default(3),
    /** An order still unknown to Binance this long after its send is treated as never accepted. */
    unknown_order_grace_ms: z.number().int().min(5_000).max(600_000).default(60_000),
    /** Kill switch, daily loss, emergency stops and liquidation distance checked this often. */
    monitor_interval_ms: z.number().int().min(10_000).max(3_600_000).default(300_000),
    /** TESTNET ONLY: run the live cycle every N ms instead of daily (0 = daily; else >= 60000). */
    test_rebalance_every_ms: nonNegativeInt().default(0),
    /** TESTNET ONLY: invert the targets every other test cycle to exercise flips. */
    test_flip_targets_every_cycle: z.boolean().default(false),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new Set(value.symbols).size !== value.symbols.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['symbols'],
        message: 'strategies.trend_ensemble.symbols contains duplicates',
      });
    for (const name of value.symbols)
      if (!TREND_ENSEMBLE_FROZEN_UNIVERSE.includes(name))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['symbols'],
          message: `${name} is not in the frozen U12 universe of ens-1d-LS`,
        });
    if (value.test_rebalance_every_ms !== 0 && value.test_rebalance_every_ms < 60_000)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['test_rebalance_every_ms'],
        message: 'strategies.trend_ensemble.test_rebalance_every_ms must be 0 or >= 60000',
      });
  });

// ─── strategies.funding_xs ──────────────────────────────────────────────────
/**
 * Frozen cross-sectional funding carry `xs-7d-r1d` (H3): a paper portfolio that rebalances
 * once a day after the 00:00 UTC close (short the highest trailing 7-day funding, long the
 * lowest, dollar-neutral). Shadow only: there is no live executor and the schema rejects
 * `live` in every environment. Its ranking, legs, gross, band and costs are frozen in
 * src/strategies/funding-xs/domain/FundingXsDefinition.ts and are NOT keys here.
 * See docs/strategies/funding-xs.md.
 */
export const FUNDING_XS_FROZEN_UNIVERSE: readonly string[] = FUNDING_XS_UNIVERSE;

export const FundingXsSchema = z
  .object({
    /** off - not scheduled. shadow - paper portfolio on real public data, never orders. */
    mode: z
      .enum(['off', 'shadow'], {
        error:
          'strategies.funding_xs.mode must be off or shadow (live is not supported: shadow first, owner decision after; docs/research/PROTOCOL.md stage 7)',
      })
      .default('off'),
    /** Starting equity of the paper portfolio (USDT). Changing it needs a new state dir. */
    paper_equity_usdt: z.number().positive().default(10_000),
    /** Wait after the 00:00 UTC daily close before rebalancing (klines/funding published). */
    rebalance_delay_ms: z.number().int().min(30_000).max(21_600_000).default(120_000),
    /** Universe: the frozen U12 of the funding study (or a subset of it, e.g. after a delisting). */
    symbols: z
      .array(symbol)
      .min(1, 'strategies.funding_xs.symbols must list at least one symbol')
      .default([...FUNDING_XS_FROZEN_UNIVERSE]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new Set(value.symbols).size !== value.symbols.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['symbols'],
        message: 'strategies.funding_xs.symbols contains duplicates',
      });
    for (const name of value.symbols)
      if (!FUNDING_XS_FROZEN_UNIVERSE.includes(name))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['symbols'],
          message: `${name} is not in the frozen U12 universe of xs-7d-r1d`,
        });
  });

// ─── strategies.combo_trend_funding ─────────────────────────────────────────
/**
 * Pre-registered combination H6 (docs/research/reports/2026-12-combo-trend-funding-v1-prereg.md):
 * a derived paper portfolio computed every day from the trend-ensemble and funding-xs paper
 * books (inverse-vol weights, daily rebalance between sleeves). No orders, no data of its
 * own. Its construction is frozen in src/strategies/combo-trend-funding/domain/.
 */
export const ComboTrendFundingSchema = z
  .object({
    /** off, or shadow (needs both sleeves running: trend_ensemble and funding_xs not off). */
    mode: z
      .enum(['off', 'shadow'], {
        error: 'strategies.combo_trend_funding.mode must be off or shadow (derived paper only)',
      })
      .default('off'),
    /** Starting equity of the derived paper portfolio (USDT); it only scales the curve. */
    paper_equity_usdt: z.number().positive().default(10_000),
  })
  .strict();

export const StrategiesSchema = z
  .object({
    micro_burst: MicroBurstSchema.prefault({}),
    trend_ensemble: TrendEnsembleSchema.prefault({}),
    funding_xs: FundingXsSchema.prefault({}),
    combo_trend_funding: ComboTrendFundingSchema.prefault({}),
  })
  .strict();

// ─── protection ─────────────────────────────────────────────────────────────
/** Bracket/guardian profile for positions NOT owned by micro-burst (manual or legacy). */
export const ProtectionSchema = z
  .object({
    leverage: z.number().int().min(1).max(125).default(15),
    hard_stop_roe: z.number().lt(0, 'protection.hard_stop_roe must be negative').default(-0.15),
    tp_roe: z.number().gt(0, 'protection.tp_roe must be positive').default(0.25),
    be_roe: z.number().min(0).default(0.1),
    trailing_step: z.number().min(0).default(0.015),
    trailing_activation_roe: z.number().min(0).default(0.15),
    trailing_callback_roe: z.number().min(0).default(0.08),
    max_hold_ms: positiveInt().default(28_800_000),
  })
  .strict();

// ─── execution ──────────────────────────────────────────────────────────────
export const ExecutionSchema = z
  .object({
    /** Order-fill confirmation polling after an entry is sent. */
    confirmation_attempts: positiveInt().default(3),
    confirmation_delays_ms: z.array(nonNegativeInt()).min(1).default([300, 500, 1000]),
    /** Binance signed-request recvWindow, applied to every signed REST call. */
    recv_window_ms: z.number().int().min(1000).max(60_000).default(20_000),
    /** How often the server-time offset is re-measured (GET /fapi/v1/time). */
    clock_sync_interval_ms: z.number().int().min(5_000).default(60_000),
    /** TTL of exchangeInfo filters, leverage brackets and commission rates (invalidated on related errors). */
    metadata_cache_ttl_ms: z.number().int().min(60_000).default(21_600_000),
    /** After a definitive protective-stop rejection, block new entries on that symbol this long (or until reset). */
    block_symbol_after_stop_failure_ms: nonNegativeInt().default(3_600_000),
    /** Poll interval of the fast watcher that confirms an ambiguous initial stop. */
    unprotected_check_interval_ms: z.number().int().min(100).default(500),
    /** Close a fresh position whose initial stop is still unconfirmed after this long. */
    max_unprotected_ms: z.number().int().min(500).default(3_000),
    /** Balance/position reads come from the user-data stream while its state is younger than this. */
    account_state_max_age_ms: z.number().int().min(1_000).default(30_000),
    /**
     * Paper account equity (USDT) used in shadow/off mode when no API credentials are set:
     * the keyless exchange reports it as wallet/equity instead of reading the account.
     */
    shadow_paper_equity_usdt: z.number().positive().default(1_000),
  })
  .strict()
  .refine((value) => value.confirmation_delays_ms.length >= value.confirmation_attempts, {
    message: 'execution.confirmation_delays_ms needs one delay per confirmation attempt',
    path: ['confirmation_delays_ms'],
  })
  .refine((value) => value.unprotected_check_interval_ms < value.max_unprotected_ms, {
    message: 'execution.unprotected_check_interval_ms must be < execution.max_unprotected_ms',
    path: ['unprotected_check_interval_ms'],
  });

// ─── market_data ────────────────────────────────────────────────────────────
/** WebSocket reconnect policy (exponential backoff with full jitter) and snapshot pacing. */
export const MarketDataSchema = z
  .object({
    /** First reconnect delay ceiling; attempt n waits random(0, min(cap, base * 2^n)). */
    reconnect_base_delay_ms: z.number().int().min(50).default(500),
    /** Upper bound of any reconnect delay. */
    reconnect_max_delay_ms: z.number().int().min(1_000).default(30_000),
    /** A connection open this long resets the backoff attempt counter. */
    stable_connection_ms: z.number().int().min(1_000).default(60_000),
    /** Reconnect proactively before Binance's 24 h forced disconnect. */
    proactive_reconnect_ms: z.number().int().min(60_000).max(86_000_000).default(82_800_000),
    /** Minimum spacing between order-book snapshot requests (resyncs after a reconnect are staggered). */
    snapshot_resync_spacing_ms: nonNegativeInt().default(1_000),
    /**
     * Price levels kept per order-book side (nearest the touch); farther levels are trimmed.
     * Consumers read the top ORDER_BOOK_FEATURE_DEPTH (20); the minimum keeps 5x headroom.
     */
    book_max_levels_per_side: z
      .number()
      .int()
      .min(MIN_BOOK_MAX_LEVELS_PER_SIDE)
      .max(10_000)
      .default(DEFAULT_BOOK_MAX_LEVELS_PER_SIDE),
  })
  .strict()
  .refine((value) => value.reconnect_base_delay_ms <= value.reconnect_max_delay_ms, {
    message: 'market_data.reconnect_base_delay_ms must be <= reconnect_max_delay_ms',
    path: ['reconnect_base_delay_ms'],
  });

// ─── user_data_stream ───────────────────────────────────────────────────────
/** Binance user-data stream (listenKey): live balances, positions and order updates. */
export const UserDataStreamSchema = z
  .object({
    /** Off = every balance/position read goes to REST (live mode only; shadow never opens it). */
    enabled: z.boolean().default(true),
    /** listenKey keepalive (Binance expires keys after 60 min without one). */
    keepalive_interval_ms: z.number().int().min(60_000).max(3_000_000).default(1_800_000),
  })
  .strict();

// ─── runtime ────────────────────────────────────────────────────────────────
export const RuntimeSchema = z
  .object({
    /** Position-supervision loop interval (open positions are checked every tick). */
    tick_interval_ms: z.number().int().min(250).default(5000),
    /** How often flat symbols are scanned for manually opened positions to adopt. */
    adoption_scan_interval_ms: z.number().int().min(1000).default(30_000),
    /** Symbols supervised in parallel per tick. */
    supervision_concurrency: positiveInt().max(32).default(4),
    /**
     * Label stamped on trade-history rows. Consecutive-loss history is read back
     * by this label, so changing it starts a fresh history.
     */
    trade_history_label: z.string().min(1).default('MICRO_LIVE'),
    /** Root for durable runtime data (journals, state, telemetry, ledgers). Relative = from the working dir. */
    data_dir: z.string().min(1).default('data'),
  })
  .strict();

// ─── logging ────────────────────────────────────────────────────────────────
export const LoggingSchema = z
  .object({
    level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    /** Human-readable console lines instead of JSON. */
    pretty: z.boolean().default(true),
    /** Also write JSON lines to <dir>/history-YYYY-MM-DD.log. */
    to_file: z.boolean().default(true),
    /** Log/journal directory. Relative = from the working dir. */
    dir: z.string().min(1).default('logs'),
    retain_days: z.number().int().min(1).max(30).default(7),
  })
  .strict();

// ─── telegram ───────────────────────────────────────────────────────────────
/**
 * Routing of an informational notification family: `reports` (the "Logs" bot; falls back
 * to the alerts bot when TELEGRAM_REPORTS_* are missing), `alerts` (the "Monitor" bot) or
 * `off`. Booleans are accepted for backward compatibility: true = reports, false = off.
 */
export const NotificationRouteSchema = z
  .union([z.boolean(), z.enum(['reports', 'alerts', 'off'])])
  .default('reports');
export type NotificationRoute = z.infer<typeof NotificationRouteSchema>;

/** Effective channel of a routed notification family (`off` = not sent). */
export function notificationChannel(route: NotificationRoute): 'reports' | 'alerts' | 'off' {
  if (route === true) return 'reports';
  if (route === false) return 'off';
  return route;
}

export const TelegramSchema = z
  .object({
    /** Master switch. Tokens and chat ids come from .env (alerts + optional reports bot). */
    enabled: z.boolean().default(true),
    notifications: z
      .object({
        /** Startup notices (banner + startup report), always on the alerts channel. */
        startup: z.boolean().default(true),
        /** Entry/exit/position messages: reports | alerts | off (true = reports). */
        trades: NotificationRouteSchema,
        /** Logged errors (deduplicated), always on the alerts channel. */
        system_errors: z.boolean().default(true),
        /** Daily summary of the trend-ensemble paper portfolio: reports | alerts | off. */
        trend_daily_summary: NotificationRouteSchema,
        /** Daily summary (rebalance, fills, equity) of the funding-xs paper portfolio. */
        funding_daily_summary: NotificationRouteSchema,
        /** Daily summary (sleeve weights, rebalance, equity) of the combo-trend-funding portfolio. */
        combo_daily_summary: NotificationRouteSchema,
      })
      .strict()
      .prefault({}),
    system_error_dedupe_ms: z.number().int().min(60_000).default(900_000),
    /**
     * Inbound /commands on the alerts bot (read-only queries). Only senders listed in
     * TELEGRAM_ALLOWED_USER_IDS are answered, in a private chat or in TELEGRAM_CHAT_ID.
     */
    commands_enabled: z.boolean().default(false),
    /** State-changing commands (/reset_risk). Needs commands_enabled too. */
    action_commands_enabled: z.boolean().default(false),
    /**
     * State file of the server monitor (`ops:server-monitor`), read by /health and /alerts.
     * `~` expands to the home directory; empty = not read.
     */
    server_monitor_state_file: z.string().default('~/.local/state/berzerker-monitor/state.json'),
  })
  .strict();

// ─── observability ──────────────────────────────────────────────────────────
/** Decision classes of the black box (see src/observability/DecisionBlackBoxPolicy.ts). */
export const DecisionBlackBoxClassSchema = z.enum([
  'ENTRY_INTENT',
  'REJECTED_AT_EXECUTION',
  'FINAL_VALIDATION',
  'LATE_STAGE_REJECT',
  'EVALUATION_ERROR',
  'EARLY_FILTER',
]);

export const DecisionBlackBoxSchema = z
  .object({
    /**
     * off        - persist no decision (summary line only).
     * actionable - persist only actionable decisions (everything but EARLY_FILTER).
     * sampled    - actionable + a `hold_sample_rate` fraction of EARLY_FILTER as COMPACT records.
     * full       - persist every decision with FULL_REPLAY evidence + market snapshot (research;
     *              ~11 GB/day gzipped with 11 symbols).
     */
    mode: z.enum(['off', 'actionable', 'sampled', 'full']).default('actionable'),
    /** Fraction of EARLY_FILTER decisions kept (COMPACT, no snapshot) when mode=sampled. */
    hold_sample_rate: pct('observability.decision_blackbox.hold_sample_rate').default(0),
    /** Classes stored with FULL_REPLAY evidence and a market snapshot; others are COMPACT. */
    full_replay_for: z
      .array(DecisionBlackBoxClassSchema)
      .default(['ENTRY_INTENT', 'FINAL_VALIDATION', 'REJECTED_AT_EXECUTION']),
    /** Rotated black-box/snapshot/telemetry files older than this are deleted. */
    retention_days: positiveInt().default(14),
    /** Total disk budget (MB) of those sinks; oldest rotated files are deleted beyond it. */
    max_total_mb: positiveInt().default(5_000),
    /** How often the retention sweep runs (also once at startup). */
    retention_check_interval_ms: z.number().int().min(60_000).default(600_000),
    /** Per-symbol decision counter line (`decision_blackbox_summary`); 0 disables it. */
    summary_interval_ms: nonNegativeInt().default(300_000),
  })
  .strict();

export const ObservabilitySchema = z
  .object({
    decision_blackbox: DecisionBlackBoxSchema.prefault({}),
  })
  .strict();

// ─── diagnostics ────────────────────────────────────────────────────────────
export const DiagnosticsSchema = z
  .object({
    enabled: z.boolean().default(true),
    host: z.string().min(1).default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(8010),
  })
  .strict();

// ─── alerts ─────────────────────────────────────────────────────────────────
/**
 * Health conditions shared by `GET /ready` (diagnostics server) and the periodic
 * AlertMonitor (src/observability/AlertMonitor.ts), which logs them and sends
 * deduplicated Telegram alerts.
 */
export const AlertsSchema = z
  .object({
    /** Periodic evaluation + alerts. `/health` and `/ready` work either way. */
    enabled: z.boolean().default(true),
    /** Send alerts to Telegram (also needs telegram.enabled and credentials). Always logged. */
    telegram: z.boolean().default(true),
    /** How often the conditions are evaluated. */
    check_interval_ms: z.number().int().min(5_000).default(60_000),
    /** An alert still active is re-sent after this long (deduplication window). */
    repeat_after_ms: z.number().int().min(60_000).default(3_600_000),
    /** Send a "resolved" message when an alert clears. */
    notify_recovery: z.boolean().default(true),
    /** Alert: no market data for a subscribed symbol for this long. */
    market_data_stale_ms: z.number().int().min(10_000).default(300_000),
    /** `/ready`: market data of every subscribed symbol must be younger than this. */
    ready_market_data_max_age_ms: z.number().int().min(1_000).default(30_000),
    /** Alert: a market-data WebSocket not open for this long. */
    ws_disconnected_ms: z.number().int().min(10_000).default(300_000),
    /** Alert and `/ready`: supervision loop without a tick for this long. */
    loop_stalled_ms: z.number().int().min(5_000).default(60_000),
    /** Alert and `/ready`: absolute local-vs-Binance clock offset above this. */
    clock_max_offset_ms: positiveInt().default(1_000),
    /** Alert and `/ready`: last successful server-time sync older than this. */
    clock_sync_max_age_ms: z.number().int().min(60_000).default(600_000),
    /** Alert and `/ready`: free space of the data_dir / logging.dir filesystem below this (MB). */
    disk_min_free_mb: positiveInt().default(1_024),
    /** Alert: filesystem of data_dir / logging.dir fuller than this fraction. */
    disk_max_used_pct: pct('alerts.disk_max_used_pct').default(0.9),
    /** Alert: total size of runtime.data_dir above this (MB). */
    data_dir_max_mb: positiveInt().default(20_000),
    /** Alert: total size of logging.dir above this (MB). */
    logs_dir_max_mb: positiveInt().default(10_000),
    /** Directory sizes are walked at most this often (the walk is not free). */
    dir_size_check_interval_ms: z.number().int().min(60_000).default(600_000),
    /** Alert: more than this many boots within `restart_window_ms` (boot counter in data_dir). */
    restart_max_boots: positiveInt().default(5),
    restart_window_ms: z.number().int().min(60_000).default(1_800_000),
  })
  .strict();

// ─── testnet_faults ─────────────────────────────────────────────────────────
/**
 * Fault injection for validating the live execution path on Binance TESTNET only
 * (docs/TESTNET_VALIDATION.md). Everything defaults to off; any non-default value
 * is rejected when `bot.environment` is `mainnet`. Wired only in the composition
 * root as decorators around the exchange port and the WebSocket clients.
 */
export const TestnetFaultsSchema = z
  .object({
    /** Added to the local clock before the ServerClock correction (proves the sync fixes it). */
    clock_skew_ms: z.number().int().min(-60_000).max(60_000).default(0),
    /** The next n protective stop placements fail as if Binance returned -2021. */
    reject_next_stops: nonNegativeInt().max(100).default(0),
    /** Accepted stops stay invisible to confirmation reads this long (triggers the unprotected watcher). */
    delay_stop_confirmation_ms: nonNegativeInt().max(600_000).default(0),
    /** Force-close the market-data sockets once, this long after the first one is created (0 = off). */
    drop_market_ws_after_ms: nonNegativeInt().default(0),
    /** Force-close the user-data stream socket once, this long after it is created (0 = off). */
    drop_user_stream_after_ms: nonNegativeInt().default(0),
  })
  .strict();

export type TestnetFaults = z.infer<typeof TestnetFaultsSchema>;

/** Names of the `testnet_faults` keys whose value differs from the default (all off). */
export function activeTestnetFaults(faults: TestnetFaults): (keyof TestnetFaults)[] {
  return (Object.keys(faults) as (keyof TestnetFaults)[]).filter((key) => faults[key] !== 0);
}

// ─── root ───────────────────────────────────────────────────────────────────
export const BotConfigSchema = z
  .object({
    bot: BotSectionSchema.prefault({}),
    universe: UniverseSchema,
    risk: RiskSchema.prefault({}),
    strategies: StrategiesSchema.prefault({}),
    protection: ProtectionSchema.prefault({}),
    execution: ExecutionSchema.prefault({}),
    market_data: MarketDataSchema.prefault({}),
    user_data_stream: UserDataStreamSchema.prefault({}),
    runtime: RuntimeSchema.prefault({}),
    logging: LoggingSchema.prefault({}),
    telegram: TelegramSchema.prefault({}),
    observability: ObservabilitySchema.prefault({}),
    diagnostics: DiagnosticsSchema.prefault({}),
    alerts: AlertsSchema.prefault({}),
    testnet_faults: TestnetFaultsSchema.prefault({}),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.bot.environment === 'mainnet')
      for (const key of activeTestnetFaults(config.testnet_faults))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['testnet_faults', key],
          message: 'fault injection is only allowed with bot.environment: testnet',
        });
    const trend = config.strategies.trend_ensemble;
    // Live trend orders are fake-money only until the owner lifts this after the shadow.
    if (trend.mode === 'live' && config.bot.environment !== 'testnet')
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['strategies', 'trend_ensemble', 'mode'],
        message: TREND_LIVE_MAINNET_REFUSAL,
      });
    // Both default to off (0 / false): any other value only makes sense on fake money.
    if (config.bot.environment !== 'testnet')
      for (const key of TREND_TESTNET_ONLY_KEYS)
        if (trend[key])
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['strategies', 'trend_ensemble', key],
            message: `strategies.trend_ensemble.${key} is only allowed with bot.environment: testnet`,
          });
    const combo = config.strategies.combo_trend_funding;
    if (combo.mode !== 'off')
      for (const [key, mode] of [
        ['trend_ensemble', trend.mode],
        ['funding_xs', config.strategies.funding_xs.mode],
      ] as const)
        if (mode === 'off')
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['strategies', 'combo_trend_funding', 'mode'],
            message: `strategies.combo_trend_funding needs both sleeves: strategies.${key}.mode is off`,
          });
    const universe = new Set(config.universe.symbols);
    if (trend.mode === 'live') {
      // Universe symbols are supervised/adopted by the micro-burst position runtime: a trend
      // position there would get brackets and a max-hold close. Keep the two books apart.
      const shared = trend.symbols.filter((name) => universe.has(name));
      if (shared.length)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['strategies', 'trend_ensemble', 'symbols'],
          message: `trend_ensemble live symbols must not be in universe.symbols (supervised by the micro-burst runtime): ${shared.join(', ')}`,
        });
    }
    for (const name of Object.keys(config.strategies.micro_burst.symbol_overrides)) {
      if (!universe.has(name))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['strategies', 'micro_burst', 'symbol_overrides', name],
          message: `${name} is not listed in universe.symbols`,
        });
    }
    if (new Set(config.universe.symbols).size !== config.universe.symbols.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['universe', 'symbols'],
        message: 'universe.symbols contains duplicates',
      });
    const roundTrip = config.strategies.micro_burst.exit_policy.exit_estimated_round_trip_cost_bps;
    const reserve = config.risk.fee_reserve_bps;
    if (roundTrip !== undefined && reserve < roundTrip)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['risk', 'fee_reserve_bps'],
        message: `fee_reserve_bps (${reserve}) must be >= exit_policy.exit_estimated_round_trip_cost_bps (${roundTrip})`,
      });
  });

/** Fully-defaulted, validated configuration. Treat as read-only (it is deep-frozen at load). */
export type BotConfig = z.infer<typeof BotConfigSchema>;
export type BotMode = BotConfig['bot']['mode'];
export type BotEnvironment = BotConfig['bot']['environment'];
