import { describe, expect, it } from 'vitest';
import { UNKNOWN_COMMIT_SHA } from '../../config/buildInfo';
import { testConfig } from '../../testing/testConfig';
import { TradingSettings } from './TradingSettings';

describe('TradingSettings', () => {
  it('exposes read-once views of the YAML config', () => {
    const settings = new TradingSettings(
      testConfig({ bot: { mode: 'live' }, execution: { fee_buffer_pct: 0.02 } }),
      { codeCommitSha: 'a'.repeat(40), configHash: 'c'.repeat(64) },
    );
    expect(settings.getMicroBurstConfig().mode).toBe('LIVE');
    expect(settings.getUniverseSymbols()).toEqual(['ETHUSDT', 'BTCUSDT']);
    expect(settings.execution).toMatchObject({ feeBufferPct: 0.02, confirmationAttempts: 3 });
    expect(settings.getMicroBurstProvenance()).toMatchObject({
      codeCommitSha: 'a'.repeat(40),
      configHash: 'c'.repeat(64),
      cohortId: `MB-COHORT-${'a'.repeat(12)}-${'c'.repeat(12)}`,
      officialCohortReady: true,
    });
  });

  it('hands out copies so callers cannot mutate shared settings', () => {
    const settings = new TradingSettings(testConfig(), {
      codeCommitSha: UNKNOWN_COMMIT_SHA,
      configHash: 'c'.repeat(64),
    });
    const first = settings.getMicroBurstConfig();
    first.mode = 'LIVE';
    first.symbols.ETHUSDT.enabled = false;
    expect(settings.getMicroBurstConfig().mode).toBe('SHADOW');
    expect(settings.getMicroBurstConfig().symbols.ETHUSDT.enabled).toBe(true);
    expect(settings.getMicroBurstProvenance().officialCohortReady).toBe(false);
  });
});
