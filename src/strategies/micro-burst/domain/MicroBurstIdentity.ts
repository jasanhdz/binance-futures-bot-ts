import { StrategyIdentity } from '../../../core/strategy/StrategyIdentity';
import * as crypto from 'crypto';

export const MICRO_BURST_VERSION = 'MICRO';
export const MICRO_BURST_STRATEGY_SHA256 = crypto
  .createHash('sha256')
  .update('MICRO_MARGIN_FRACTION_20_30_NET_LOSS_3')
  .digest('hex');

/**
 * Strategy identity stamped on intents, trades and journals for traceability.
 * `codeCommitSha` is the running git commit and `configSha256` the effective bot-config
 * hash (both computed at startup). They describe what ran; they never gate trading.
 * Called without arguments (unit tests) the identity is marked UNKNOWN.
 */
export function createMicroBurstIdentity(
  codeCommitSha = 'UNKNOWN',
  configSha256 = 'UNKNOWN',
): StrategyIdentity {
  return {
    strategyId: 'MICRO_BURST',
    strategyVersion: 'MICRO',
    freezeState: 'FROZEN_LIVE',
    codeCommitSha,
    configHash: `sha256:${configSha256}`,
    strategyHash: `sha256:${MICRO_BURST_STRATEGY_SHA256}`,
  };
}

/** Stable across processes and independent of insertion order for a chronological episode. */
export function createMicroBurstEpisodeId(
  symbol: string,
  side: string,
  startedAtMs: number,
  cohortId = '',
): string {
  const digest = crypto
    .createHash('sha256')
    // Keep the historical causal hash stable while exposing only the canonical prefix.
    .update(
      `${symbol}\u0000${side}\u0000${cohortId.replace(/^MICRO:/, 'reaction-entry-2-contextual-shadow:')}\u0000${startedAtMs}`,
    )
    .digest('hex')
    .slice(0, 24);
  return `MB-EP-${digest}`;
}
