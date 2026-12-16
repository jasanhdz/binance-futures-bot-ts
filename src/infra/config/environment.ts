import 'dotenv/config';
import { NinjaConfigManager } from './ConfigLoader';

// ═══════════════════════════════════════════════════════════════════════════
// YAML CONFIG LOADER
// ═══════════════════════════════════════════════════════════════════════════

const ninjaConfig = new NinjaConfigManager();
const trading = ninjaConfig.trading;

// Symbol universe (YAML `universe.symbols`)
const SYMBOL_LIST = ninjaConfig.getUniverseSymbols();

// Defaults
const DEFAULT_LEVERAGE = ninjaConfig.system.global_leverage_default ?? 10;

function numberEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function csvEnv(name: string): string[] {
  return (process.env[name] || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORTED CONFIG
// ═══════════════════════════════════════════════════════════════════════════

export const CONFIG = {
  // --- Binance Credentials (ENV) ---
  API_KEY: process.env.BINANCE_API_KEY || '',
  API_SECRET: process.env.BINANCE_API_SECRET || '',
  IS_TESTNET: process.env.IS_TESTNET === '1',
  HTTP_FUTURES:
    process.env.IS_TESTNET === '1'
      ? 'https://testnet.binancefuture.com'
      : 'https://fapi.binance.com',
  WS_FUTURES:
    process.env.IS_TESTNET === '1'
      ? 'wss://fstream.binancefuture.com/ws'
      : 'wss://fstream.binancefuture.com/ws',

  // --- Bot Timing (ENV) ---
  BOT_STAGGER_MS: Number(process.env.BOT_STAGGER_MS ?? 2_000),
  BOT_INTERVAL_SEC: Number(process.env.BOT_INTERVAL_SEC ?? 10),

  // --- Symbols & Sizing (YAML) ---
  SYMBOL: SYMBOL_LIST[0] ?? '',
  SYMBOLS: SYMBOL_LIST,
  SYMBOL_LEVERAGE: {} as Record<string, number>,
  SYMBOL_SHARE: trading.capital_usage_default,

  LEVERAGE: DEFAULT_LEVERAGE,
  CAPITAL_USAGE_PCT: trading.capital_usage_default,
  MIN_WALLET_RESERVE_USDT: trading.min_wallet_reserve_usdt,
  FEE_BUFFER_PCT: trading.fee_buffer_pct,

  // --- Risk Management (YAML) ---
  MAX_RISK_PCT: trading.max_risk_pct,
  LOW_FUNDS_WALLET_THRESHOLD: trading.low_funds_threshold,

  // --- Runtime mode label (ENV). Recorded in trade history; the runtime trades micro-burst only. ---
  TRADING_MODE: process.env.TRADING_MODE || 'MICRO_LIVE',

  // --- Telegram inbound commands (ENV, disabled by default) ---
  TELEGRAM_COMMANDS_ENABLED: process.env.TELEGRAM_COMMANDS_ENABLED === '1',
  TELEGRAM_ALLOWED_CHAT_IDS:
    csvEnv('TELEGRAM_ALLOWED_CHAT_IDS').length > 0
      ? csvEnv('TELEGRAM_ALLOWED_CHAT_IDS')
      : csvEnv('TELEGRAM_CHAT_ID'),
  TELEGRAM_ALLOWED_USER_IDS: csvEnv('TELEGRAM_ALLOWED_USER_IDS'),

  // --- Re-entry Logic (YAML) ---
  REENTER_ON_TP: trading.reenter_on_tp,
  POST_EXIT_TIMEOUT_MS: trading.post_exit_timeout_ms,
  VOL_FACTOR_REENTER: trading.vol_factor_reenter,
} as const;

export type BotConfig = typeof CONFIG;
