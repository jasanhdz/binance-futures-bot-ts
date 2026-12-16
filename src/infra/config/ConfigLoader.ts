/**
 * NinjaConfigManager (YAML Edition)
 *
 * Loads configuration from 'regime_config.yaml' (or REGIME_CONFIG).
 * The runtime trades only the micro-burst strategy; the remaining neutral
 * sections describe the symbol universe, shared risk limits and the
 * protective bracket profile applied to positions not owned by micro-burst
 * (manual/external or legacy positions recovered from persisted state).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

import { ProtectionConfig } from '../../app/ports/ProtectionConfig';
import type { MicroBurstRuntimeConfig } from '../../strategies/micro-burst/application/MicroBurstRuntimeTypes';
import { parseMicroBurstConfig } from '../../strategies/micro-burst/application/MicroBurstConfigLoader';

// ═══════════════════════════════════════════════════════════════════════════
// TYPE DEFINITIONS
// ═══════════════════════════════════════════════════════════════════════════

export interface SystemConfig {
  tick_interval_ms: number;
  max_trades_per_day: number;
  global_leverage_default: number;
}

export interface TradingConfig {
  capital_usage_default: number;
  min_wallet_reserve_usdt: number;
  fee_buffer_pct: number;
  max_risk_pct: number;
  low_funds_threshold: number;
  reenter_on_tp: boolean;
  post_exit_timeout_ms: number;
  vol_factor_reenter: number;
}

export interface UniverseYamlConfig {
  symbols?: string[];
}

export interface RiskYamlConfig {
  max_trades_per_day?: number;
  min_cooldown_ms?: number;
  daily_loss_stop_pct?: number;
  max_liquidity_stress?: number;
  require_brackets?: boolean;
}

/** Neutral shared risk limits (snake_case YAML `risk:` section, camelCase at runtime). */
export interface RiskConfig {
  maxTradesPerDay: number;
  minCooldownMs: number;
  dailyLossStopPct: number;
  maxLiquidityStress: number;
  requireBrackets: boolean;
}

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  maxTradesPerDay: 20,
  minCooldownMs: 900_000,
  dailyLossStopPct: 0.05,
  maxLiquidityStress: 0.7,
  requireBrackets: true,
};

/** Bracket/guardian profile for positions that are not owned by micro-burst. */
export interface ProtectionYamlConfig {
  leverage?: number;
  hard_stop_roe?: number;
  tp_roe?: number;
  max_hold_ms?: number;
  max_trade_duration_ms?: number;
  be_roe?: number;
  trailing_step?: number;
  trailing_activation_roe?: number;
  trailing_callback_roe?: number;
}

export const DEFAULT_PROTECTION_CONFIG: ProtectionConfig = {
  leverage: 15,
  hardStopRoe: -0.15,
  tpRoe: 0.25,
  maxHoldMs: 28_800_000,
  beRoe: 0.1,
};

export interface GuardianYamlDerivedConfig {
  beTriggerRoe: number;
  beOffsetPct: number;
  trailingDev: number;
  trailingActivationRoe?: number;
  trailingCallbackRoe?: number;
  useAtrTrailing?: boolean;
  atrMultiplier?: number;
}

export interface NinjaYamlConfig {
  TRADING?: TradingConfig;
  SYSTEM: SystemConfig;
  universe?: UniverseYamlConfig;
  risk?: RiskYamlConfig;
  protection?: ProtectionYamlConfig;
  micro_burst?: {
    enabled?: boolean;
    mode?: 'OFF' | 'SHADOW' | 'LIVE';
    symbols?: Record<
      string,
      {
        enabled?: boolean;
        btcConflictThresholdBps?: number;
        bookDepthLevels?: number;
        bookDepthSpeed?: '100ms' | '250ms' | '500ms';
      }
    >;
    prospective_validation?: {
      enabled?: boolean;
      cohort_id?: string;
      horizons_ms?: number[];
      conservative_entry_slippage_bps?: number;
    };
    market_archive?: {
      enabled?: boolean;
      root_dir?: string;
      sqlite_path?: string;
      trade_retention_ms?: number;
      book_checkpoint_interval_ms?: number;
      raw_trade_archive?: boolean;
      raw_depth_archive?: boolean;
      compression?: 'gzip';
    };
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG MANAGER CLASS
// ═══════════════════════════════════════════════════════════════════════════

export class NinjaConfigManager {
  private config: NinjaYamlConfig;
  private configPath: string;
  private lastLoadTime: number = 0;
  private readonly RELOAD_INTERVAL_MS = 30000;

  constructor(configPath?: string) {
    // Priority: 1. REGIME_CONFIG env var (.live.yaml for bot)
    //           2. Constructor argument (for tests)
    //           3. Default (regime_config.yaml - sandbox)
    const envPath = process.env.REGIME_CONFIG;

    if (envPath) {
      this.configPath = path.resolve(envPath);
      console.log(`[NinjaConfig] Using LIVE config from env: ${this.configPath}`);
    } else if (configPath) {
      this.configPath = path.resolve(configPath);
    } else {
      this.configPath = path.resolve(__dirname, '../../..', 'regime_config.yaml');
    }

    this.config = this.loadConfig();
  }

  /**
   * Load configuration from YAML file
   */
  private loadConfig(): NinjaYamlConfig {
    try {
      const rawData = fs.readFileSync(this.configPath, 'utf-8');
      this.lastLoadTime = Date.now();

      const parsed = yaml.load(rawData) as NinjaYamlConfig;
      const symbolCount = parsed?.universe?.symbols?.length ?? 0;

      console.log(`[NinjaConfig] Loaded config with ${symbolCount} universe symbols`);

      return parsed;
    } catch (error) {
      console.error(`[NinjaConfig] Failed to load config from ${this.configPath}:`, error);
      throw new Error(`CONFIG_LOAD_FAILED: ${this.configPath}: ${String(error)}`);
    }
  }

  /**
   * Hot-reload config if file was modified
   */
  reloadIfNeeded(): boolean {
    if (Date.now() - this.lastLoadTime < this.RELOAD_INTERVAL_MS) {
      return false;
    }

    try {
      const stats = fs.statSync(this.configPath);
      if (stats.mtimeMs > this.lastLoadTime) {
        this.config = this.loadConfig();
        console.log('[NinjaConfig] Configuration reloaded (YAML)');
        return true;
      }
    } catch (e) {
      // File might not exist, ignore
    }
    return false;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // GETTERS
  // ═══════════════════════════════════════════════════════════════════════════

  get system(): SystemConfig {
    return this.config.SYSTEM;
  }

  get trading(): TradingConfig {
    return (
      this.config.TRADING || {
        capital_usage_default: 1.0,
        min_wallet_reserve_usdt: 0,
        fee_buffer_pct: 0.0004,
        max_risk_pct: 0,
        low_funds_threshold: 2,
        reenter_on_tp: true,
        post_exit_timeout_ms: 60000,
        vol_factor_reenter: 1.5,
      }
    );
  }

  getMicroBurstConfig(): MicroBurstRuntimeConfig {
    return parseMicroBurstConfig({ micro_burst: this.config.micro_burst });
  }

  /**
   * Symbol universe the runtime manages (market data, recovery, position supervision).
   * Falls back to the enabled micro-burst symbols when `universe.symbols` is absent.
   */
  getUniverseSymbols(): string[] {
    const configured = Array.isArray(this.config.universe?.symbols)
      ? this.config.universe!.symbols!
      : Object.entries(this.config.micro_burst?.symbols ?? {})
          .filter(([, value]) => value?.enabled === true)
          .map(([symbol]) => symbol);
    return [...new Set(configured.map((symbol) => this.normalizeSymbol(symbol)).filter(Boolean))];
  }

  getRiskConfig(): RiskConfig {
    const raw = this.config.risk ?? {};
    return {
      maxTradesPerDay: this.finiteNumber(
        raw.max_trades_per_day,
        DEFAULT_RISK_CONFIG.maxTradesPerDay,
      ),
      minCooldownMs: this.finiteNumber(raw.min_cooldown_ms, DEFAULT_RISK_CONFIG.minCooldownMs),
      dailyLossStopPct: this.finiteNumber(
        raw.daily_loss_stop_pct,
        DEFAULT_RISK_CONFIG.dailyLossStopPct,
      ),
      maxLiquidityStress: this.finiteNumber(
        raw.max_liquidity_stress,
        DEFAULT_RISK_CONFIG.maxLiquidityStress,
      ),
      requireBrackets: raw.require_brackets !== false,
    };
  }

  /** Protective bracket profile for non-micro (external/legacy) positions. */
  getProtectionConfig(): ProtectionConfig {
    const raw = this.config.protection;
    if (!raw) return { ...DEFAULT_PROTECTION_CONFIG };
    return {
      leverage: this.finiteNumber(raw.leverage, DEFAULT_PROTECTION_CONFIG.leverage),
      hardStopRoe: this.finiteNumber(raw.hard_stop_roe, DEFAULT_PROTECTION_CONFIG.hardStopRoe),
      tpRoe: this.finiteNumber(raw.tp_roe, DEFAULT_PROTECTION_CONFIG.tpRoe),
      maxHoldMs:
        raw.max_trade_duration_ms || raw.max_hold_ms || DEFAULT_PROTECTION_CONFIG.maxHoldMs,
      beRoe: raw.be_roe ?? DEFAULT_PROTECTION_CONFIG.beRoe,
      trailingActivationRoe: raw.trailing_activation_roe,
      trailingCallbackRoe: raw.trailing_callback_roe,
    };
  }

  /** Guardian (break-even / trailing) settings derived from the protection profile. */
  getGuardianConfig(): GuardianYamlDerivedConfig {
    const raw = this.config.protection ?? {};
    return {
      beTriggerRoe: raw.be_roe ?? 0.1,
      beOffsetPct: 0.003, // Hardcoded 0.3% offset (standard fee cover)
      trailingDev: raw.trailing_step ?? 0.015,
      trailingActivationRoe: raw.trailing_activation_roe ?? 0.15,
      trailingCallbackRoe: raw.trailing_callback_roe ?? 0.3,
      useAtrTrailing: true,
      atrMultiplier: 1.5,
    };
  }

  private normalizeSymbol(symbol?: string): string {
    return (symbol || '').trim().toUpperCase();
  }

  private finiteNumber(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// SINGLETON INSTANCE
// ═══════════════════════════════════════════════════════════════════════════

let _instance: NinjaConfigManager | null = null;

export function getNinjaConfig(): NinjaConfigManager {
  if (!_instance) {
    _instance = new NinjaConfigManager();
  }
  return _instance;
}
