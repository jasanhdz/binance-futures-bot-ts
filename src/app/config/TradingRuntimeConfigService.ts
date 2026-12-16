import { microBurstConfigHash } from '../../strategies/micro-burst/application/MicroBurstConfigHash';
import { DEFAULT_GUARDIAN_CONFIG, GuardianConfig } from '../../domain/services/ProfitGuardian';
import { ProtectionConfig } from '../ports/ProtectionConfig';
import {
  DEFAULT_PROTECTION_CONFIG,
  DEFAULT_RISK_CONFIG,
  NinjaConfigManager,
  RiskConfig,
} from '../../infra/config/ConfigLoader';
import {
  mergeMicroBurstConfigs,
  parseMicroBurstConfig,
} from '../../strategies/micro-burst/application/MicroBurstConfigLoader';

/** Default profit-protection parameters used when moving stops of non-micro positions. */
export const DEFAULT_IMMEDIATE_TRIGGER_BUFFER_PCT = 0.001;

export class TradingRuntimeConfigService {
  constructor(private readonly manager: NinjaConfigManager) {}

  getMicroBurstConfig(): ReturnType<typeof parseMicroBurstConfig> {
    const manager = this.manager as NinjaConfigManager & {
      getMicroBurstConfig?: () => ReturnType<typeof parseMicroBurstConfig>;
    };
    const base = manager.getMicroBurstConfig
      ? manager.getMicroBurstConfig()
      : parseMicroBurstConfig({});
    return mergeMicroBurstConfigs(base, {
      prospectiveValidation:
        process.env.PHANTOM_MICRO_BURST_PROSPECTIVE_VALIDATION === undefined
          ? undefined
          : { enabled: process.env.PHANTOM_MICRO_BURST_PROSPECTIVE_VALIDATION === 'true' },
      marketArchive:
        process.env.PHANTOM_MICRO_BURST_MARKET_ARCHIVE === undefined
          ? undefined
          : { enabled: process.env.PHANTOM_MICRO_BURST_MARKET_ARCHIVE === 'true' },
    });
  }

  getMicroBurstProvenance(config: ReturnType<typeof parseMicroBurstConfig>) {
    const configHash = microBurstConfigHash(config);
    const codeCommitSha =
      process.env.GIT_COMMIT_SHA ?? process.env.GITHUB_SHA ?? process.env.COMMIT_SHA ?? 'UNKNOWN';
    const requestedCohort = config.prospectiveValidation?.cohortId;
    const cohortId =
      requestedCohort ?? `MB-COHORT-${codeCommitSha.slice(0, 12)}-${configHash.slice(0, 12)}`;
    return {
      codeCommitSha,
      configHash,
      cohortId,
      officialCohortReady: codeCommitSha !== 'UNKNOWN' && cohortId.startsWith('MB-COHORT-'),
    };
  }

  /** Neutral shared risk limits (`risk:` YAML section). */
  getRiskConfig(): RiskConfig {
    const manager = this.manager as Partial<NinjaConfigManager>;
    return typeof manager.getRiskConfig === 'function'
      ? manager.getRiskConfig()
      : { ...DEFAULT_RISK_CONFIG };
  }

  /** Bracket profile for non-micro (external/legacy) positions (`protection:` YAML section). */
  getProtectionConfig(): ProtectionConfig {
    const manager = this.manager as Partial<NinjaConfigManager>;
    return typeof manager.getProtectionConfig === 'function'
      ? manager.getProtectionConfig()
      : { ...DEFAULT_PROTECTION_CONFIG };
  }

  getGuardianConfig(protection?: ProtectionConfig): GuardianConfig {
    const manager = this.manager as Partial<NinjaConfigManager>;
    if (typeof manager.getGuardianConfig === 'function') {
      return manager.getGuardianConfig();
    }
    return {
      ...DEFAULT_GUARDIAN_CONFIG,
      beTriggerRoe: protection?.beRoe ?? DEFAULT_GUARDIAN_CONFIG.beTriggerRoe,
      trailingActivationRoe:
        protection?.trailingActivationRoe ?? DEFAULT_GUARDIAN_CONFIG.trailingActivationRoe,
      trailingCallbackRoe:
        protection?.trailingCallbackRoe ?? DEFAULT_GUARDIAN_CONFIG.trailingCallbackRoe,
      atrMultiplier: 1.5,
    };
  }

  /** Symbol universe; falls back to the supplied list when the manager is a test double. */
  getUniverseSymbols(fallbackSymbols: readonly string[] = []): string[] {
    const manager = this.manager as Partial<NinjaConfigManager>;
    const symbols =
      typeof manager.getUniverseSymbols === 'function' ? manager.getUniverseSymbols() : [];
    return symbols.length > 0 ? symbols : [...fallbackSymbols];
  }
}
