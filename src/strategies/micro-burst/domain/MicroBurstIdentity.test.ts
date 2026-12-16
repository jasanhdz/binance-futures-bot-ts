import { describe, expect, it } from 'vitest';
import { hasLiveAuthority } from '../../../core/strategy/StrategyIdentity';
import {
  createMicroBurstIdentity,
  createMicroBurstEpisodeId,
  MICRO_BURST_STRATEGY_SHA256,
  MICRO_BURST_VERSION,
} from './MicroBurstIdentity';

describe('Micro Burst canonical identity', () => {
  it('preserves the causal episode digest across the historical namespace rename', () => {
    const historical = createMicroBurstEpisodeId(
      'ETHUSDT',
      'LONG',
      1234,
      'reaction-entry-2-contextual-shadow:SUPPORT:100:1000',
    );
    expect(createMicroBurstEpisodeId('ETHUSDT', 'LONG', 1234, 'MICRO:SUPPORT:100:1000')).toBe(
      historical,
    );
    expect(historical).toMatch(/^MB-EP-[a-f0-9]{24}$/);
  });

  it('stamps the running commit and effective config hash for traceability', () => {
    const identity = createMicroBurstIdentity('a'.repeat(40), 'c'.repeat(64));
    expect(identity).toMatchObject({
      strategyId: 'MICRO_BURST',
      strategyVersion: 'MICRO',
      freezeState: 'FROZEN_LIVE',
      codeCommitSha: 'a'.repeat(40),
      configHash: `sha256:${'c'.repeat(64)}`,
      strategyHash: `sha256:${MICRO_BURST_STRATEGY_SHA256}`,
    });
    expect(MICRO_BURST_VERSION).toBe(identity.strategyVersion);
    expect(hasLiveAuthority(identity, 'LIVE')).toBe(true);
  });

  it('does not depend on approval environment variables or a matching approved commit', () => {
    // Any commit/config pair is a valid identity; live trading is governed by bot.mode.
    const one = createMicroBurstIdentity('1'.repeat(40), 'd'.repeat(64));
    const other = createMicroBurstIdentity('2'.repeat(40), 'e'.repeat(64));
    expect(hasLiveAuthority(one, 'LIVE')).toBe(true);
    expect(hasLiveAuthority(other, 'LIVE')).toBe(true);
  });

  it('marks an identity created without provenance as UNKNOWN (unit-test default)', () => {
    const identity = createMicroBurstIdentity();
    expect(identity.codeCommitSha).toBe('UNKNOWN');
    expect(identity.configHash).toBe('sha256:UNKNOWN');
  });

  it('keeps the generic strategy-identity checks for retired or unfrozen strategies', () => {
    const identity = createMicroBurstIdentity('a'.repeat(40), 'c'.repeat(64));
    expect(hasLiveAuthority({ ...identity, freezeState: 'RETIRED' }, 'LIVE')).toBe(false);
    expect(hasLiveAuthority({ ...identity, freezeState: 'DRAFT' }, 'LIVE')).toBe(false);
    expect(hasLiveAuthority(identity, 'SHADOW')).toBe(false);
  });
});
