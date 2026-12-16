import { describe, expect, it } from 'vitest';
import { createMicroBurstTradePolicy, isMicroBurstTradePolicy } from './MicroBurstTradePolicy';
import { selectLeverageTier } from './MicroBurstLeveragePolicy';
import { defaultMicroBurstConfig } from './MicroBurstTypes';
import type { StrategyIdentity } from '../../StrategyIdentity';
import type { MicroBurstContextualRiskPolicy } from './MicroBurstContextualRiskPolicy';

const identity: StrategyIdentity = {
  strategyId: 'MICRO_BURST',
  strategyVersion: 'MICRO',
  freezeState: 'DRAFT',
  codeCommitSha: 'a'.repeat(40),
  configHash: `sha256:${'b'.repeat(64)}`,
};
const risk: MicroBurstContextualRiskPolicy = {
  sizingMode: 'RISK_PER_TRADE',
  perTradePct: 0.005,
  maxLeverage: 30,
  maxConsecutiveNetLosses: 3,
  resetMode: 'SIGNED_OPERATOR',
  feeReserveBps: 14,
  stopStressBps: 10,
};

describe('Micro immutable contextual trade policy', () => {
  it('round-trips a resolved snapshot; confirmation picks whether to trade, never more leverage', () => {
    const snapshot = createMicroBurstTradePolicy(identity, { ...risk, maxLeverage: 5 });
    expect(isMicroBurstTradePolicy(JSON.parse(JSON.stringify(snapshot)), identity)).toBe(true);
    expect(snapshot.config.maxLeverageHardCap).toBe(5);
    expect(selectLeverageTier(0.5, snapshot.config)).toMatchObject({
      leverage: 5,
      positionFraction: 1,
    });
    expect(selectLeverageTier(0.7, snapshot.config)).toMatchObject({
      leverage: 5,
      positionFraction: 1,
    });
    expect(selectLeverageTier(0.3, snapshot.config).tier).toBe('NO_TRADE');
    expect(defaultMicroBurstConfig().leverageTiers.high.leverage).toBe(40);
  });
  it('copies inputs and binds stop/risk/config/source fields without granting authority', () => {
    const input = { ...risk };
    const snapshot = createMicroBurstTradePolicy(identity, input);
    input.perTradePct = 0.02;
    expect(snapshot.risk.perTradePct).toBe(0.005);
    expect(
      isMicroBurstTradePolicy(snapshot, { ...identity, configHash: `sha256:${'c'.repeat(64)}` }),
    ).toBe(false);
    expect(isMicroBurstTradePolicy(snapshot, { ...identity, codeCommitSha: 'c'.repeat(40) })).toBe(
      false,
    );
    snapshot.config.exitMaxHoldMs += 1;
    expect(isMicroBurstTradePolicy(snapshot, identity)).toBe(false);
    expect(identity.freezeState).toBe('DRAFT');
  });
  it('canonicalizes key order and rejects incomplete policy identities', () => {
    const snapshot = createMicroBurstTradePolicy(identity, risk);
    const reordered = Object.fromEntries(Object.entries(snapshot).reverse());
    expect(isMicroBurstTradePolicy(reordered, identity)).toBe(true);
    for (const value of [
      null,
      {},
      { ...snapshot, policyVersion: 'REACTION' },
      { ...snapshot, digest: 'unknown' },
      { ...snapshot, risk: { ...snapshot.risk, maxLeverage: 50 } },
      { ...snapshot, risk: { ...snapshot.risk, perTradePct: 0.5 } },
    ])
      expect(isMicroBurstTradePolicy(value, identity)).toBe(false);
    expect(() =>
      createMicroBurstTradePolicy({ ...identity, codeCommitSha: 'UNKNOWN' }, risk),
    ).toThrow();
  });
});
