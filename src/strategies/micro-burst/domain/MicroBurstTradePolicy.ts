import { isMicroBurstStrategy, isMicroBurstPolicy } from '../../MicroBurstLegacy';
import { createHash } from 'node:crypto';
import type { StrategyIdentity } from '../../StrategyIdentity';
import {
  defaultMicroBurstConfig,
  validMicroBurstContextualConfig,
  type MicroBurstConfig,
} from './MicroBurstTypes';
import {
  MICRO_RISK_SIZED_POSITION_FRACTION,
  validMicroBurstContextualRiskPolicy,
  type MicroBurstContextualRiskPolicy,
} from './MicroBurstContextualRiskPolicy';

export interface MicroBurstTradePolicy {
  schemaVersion: 1;
  policyVersion: 'MICRO';
  sourceConfigHash: string;
  sourceCodeCommitSha: string;
  config: MicroBurstConfig;
  risk: MicroBurstContextualRiskPolicy;
  digest: string;
}

/** Resolved, serializable policy; approval remains the caller's separate responsibility. */
export function createMicroBurstTradePolicy(
  identity: StrategyIdentity,
  risk: MicroBurstContextualRiskPolicy,
  overrides: Partial<MicroBurstConfig> = {},
): MicroBurstTradePolicy {
  const base = { ...defaultMicroBurstConfig(), ...overrides };
  const payload = {
    schemaVersion: 1 as const,
    policyVersion: 'MICRO' as const,
    sourceConfigHash: identity.configHash!,
    sourceCodeCommitSha: identity.codeCommitSha,
    config: {
      ...base,
      contextualPolicyVersion: 'MICRO' as const,
      // Confirmation tiers decide WHETHER to trade; they never raise leverage above
      // the risk ceiling. Actual leverage/size come from risk-based sizing.
      maxLeverageHardCap: risk.maxLeverage,
      leverageTiers: {
        high: {
          ...base.leverageTiers.high,
          leverage: risk.maxLeverage,
          positionFraction: MICRO_RISK_SIZED_POSITION_FRACTION,
        },
        medium: {
          ...base.leverageTiers.medium,
          leverage: risk.maxLeverage,
          positionFraction: MICRO_RISK_SIZED_POSITION_FRACTION,
        },
      },
    },
    risk,
  };
  const digest = `sha256:${createHash('sha256').update(canonical(payload)).digest('hex')}`;
  const snapshot = JSON.parse(JSON.stringify({ ...payload, digest })) as MicroBurstTradePolicy;
  if (!isMicroBurstTradePolicy(snapshot, identity)) throw new Error('MICRO_TRADE_POLICY_INVALID');
  return snapshot;
}

export function isMicroBurstTradePolicy(
  value: unknown,
  identity: {
    strategyId: string;
    strategyVersion: string;
    configHash?: string;
    codeCommitSha: string;
  },
): value is MicroBurstTradePolicy {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const { digest, ...policy } = value as MicroBurstTradePolicy;
    return (
      Object.keys(value).length === 7 &&
      isMicroBurstStrategy(identity.strategyId) &&
      isMicroBurstPolicy(identity.strategyVersion) &&
      policy.schemaVersion === 1 &&
      isMicroBurstPolicy(policy.policyVersion) &&
      /^sha256:[a-f0-9]{64}$/.test(policy.sourceConfigHash) &&
      /^[a-f0-9]{40}$/.test(policy.sourceCodeCommitSha) &&
      policy.sourceConfigHash === identity.configHash &&
      policy.sourceCodeCommitSha === identity.codeCommitSha &&
      validMicroBurstContextualRiskPolicy(policy.risk) &&
      isMicroBurstPolicy(policy.config.contextualPolicyVersion) &&
      validMicroBurstContextualConfig(policy.config) &&
      policy.risk.feeReserveBps >= policy.config.exitEstimatedRoundTripCostBps &&
      policy.config.maxLeverageHardCap === policy.risk.maxLeverage &&
      policy.config.leverageTiers.medium.leverage === policy.risk.maxLeverage &&
      policy.config.leverageTiers.high.leverage === policy.risk.maxLeverage &&
      policy.config.leverageTiers.medium.positionFraction === MICRO_RISK_SIZED_POSITION_FRACTION &&
      policy.config.leverageTiers.high.positionFraction === MICRO_RISK_SIZED_POSITION_FRACTION &&
      digest === `sha256:${createHash('sha256').update(canonical(policy)).digest('hex')}`
    );
  } catch {
    return false;
  }
}

function canonical(value: unknown): string {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  throw new Error('MICRO_TRADE_POLICY_NOT_JSON');
}
