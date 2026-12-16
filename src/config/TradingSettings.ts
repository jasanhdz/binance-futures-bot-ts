import type { BotConfig } from './schema';
import {
  guardianConfig,
  microBurstRuntimeConfig,
  protectionConfig,
  riskConfig,
  type RiskConfig,
} from './views';
import { UNKNOWN_COMMIT_SHA } from './buildInfo';
import type { GuardianConfig } from '../positions/ProfitGuardian';
import type { ProtectionConfig } from '../positions/ProtectionConfig';
import type { MicroBurstRuntimeConfig } from '../strategies/micro-burst/application/MicroBurstRuntimeTypes';

/** Default profit-protection parameters used when moving stops of non-micro positions. */
export const DEFAULT_IMMEDIATE_TRIGGER_BUFFER_PCT = 0.001;

/** Traceability stamped on decisions and trades. Never used to gate trading. */
export interface RuntimeProvenance {
  /** 40-hex git commit (UNKNOWN_COMMIT_SHA when git is unavailable). */
  codeCommitSha: string;
  /** sha256 hex of the effective bot config. */
  configHash: string;
}

export interface ExecutionSettings {
  feeBufferPct: number;
  confirmationAttempts: number;
  confirmationDelaysMs: number[];
  unprotectedCheckIntervalMs: number;
  maxUnprotectedMs: number;
  blockSymbolAfterStopFailureMs: number;
}

/**
 * Immutable, read-once view of the bot config for the trading runtime.
 * Built at the composition root from `BotConfig`; restart the bot to change it.
 */
export class TradingSettings {
  private readonly micro: MicroBurstRuntimeConfig;
  private readonly risk: RiskConfig;
  private readonly protection: ProtectionConfig;
  private readonly guardian: GuardianConfig;
  private readonly symbols: readonly string[];
  readonly execution: Readonly<ExecutionSettings>;

  constructor(
    config: BotConfig,
    private readonly provenance: RuntimeProvenance,
  ) {
    this.micro = microBurstRuntimeConfig(config);
    this.risk = riskConfig(config);
    this.protection = protectionConfig(config);
    this.guardian = guardianConfig(config);
    this.symbols = Object.freeze([...config.universe.symbols]);
    this.execution = Object.freeze({
      feeBufferPct: config.execution.fee_buffer_pct,
      confirmationAttempts: config.execution.confirmation_attempts,
      confirmationDelaysMs: [...config.execution.confirmation_delays_ms],
      unprotectedCheckIntervalMs: config.execution.unprotected_check_interval_ms,
      maxUnprotectedMs: config.execution.max_unprotected_ms,
      blockSymbolAfterStopFailureMs: config.execution.block_symbol_after_stop_failure_ms,
    });
  }

  /** Fresh copy per call so callers can never mutate the shared settings. */
  getMicroBurstConfig(): MicroBurstRuntimeConfig {
    return structuredClone(this.micro);
  }

  getMicroBurstProvenance(_config?: MicroBurstRuntimeConfig) {
    const { codeCommitSha, configHash } = this.provenance;
    const requestedCohort = this.micro.prospectiveValidation?.cohortId;
    const cohortId =
      requestedCohort ?? `MB-COHORT-${codeCommitSha.slice(0, 12)}-${configHash.slice(0, 12)}`;
    return {
      codeCommitSha,
      configHash,
      cohortId,
      officialCohortReady:
        codeCommitSha !== UNKNOWN_COMMIT_SHA && cohortId.startsWith('MB-COHORT-'),
    };
  }

  /** Shared entry risk limits (`risk:` YAML section). */
  getRiskConfig(): RiskConfig {
    return { ...this.risk };
  }

  /** Bracket profile for non-micro (external/legacy) positions (`protection:` YAML section). */
  getProtectionConfig(): ProtectionConfig {
    return { ...this.protection };
  }

  getGuardianConfig(_protection?: ProtectionConfig): GuardianConfig {
    return { ...this.guardian };
  }

  /** Symbol universe (`universe.symbols`). */
  getUniverseSymbols(_fallbackSymbols: readonly string[] = []): string[] {
    return [...this.symbols];
  }
}
