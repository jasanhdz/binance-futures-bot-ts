import { describe, expect, it } from 'vitest';
import { StrategyRiskLedger } from './StrategyRiskLedger';
import { TEST_PROBE } from '../testing/strategyIds';

describe('StrategyRiskLedger', () => {
  it('isolates opens and losses by strategy', () => {
    const ledger = new StrategyRiskLedger();
    const now = Date.UTC(2026, 7, 26, 12);

    ledger.recordOpen(TEST_PROBE, now);
    ledger.recordClose(TEST_PROBE, 'TEST-PROBE-1', -1, now + 1);

    expect(ledger.snapshot(TEST_PROBE, now + 2)).toMatchObject({
      tradesToday: 1,
      consecutiveLosses: 1,
    });
    expect(ledger.snapshot('MICRO_BURST', now + 2)).toMatchObject({
      tradesToday: 0,
      consecutiveLosses: 0,
    });
  });

  it('restores micro streaks without inventing opens and ignores retired-strategy closes', () => {
    const ledger = new StrategyRiskLedger();
    const now = Date.UTC(2026, 7, 26, 12);

    ledger.restoreClosedOutcomes(
      [
        // Persisted history from a retired strategy must not count against micro.
        { tradeId: 'AEGIS-TURBO-1', closedAt: new Date(now - 2).toISOString(), pnlUsdt: -1 },
        { tradeId: 'MICRO-BURST-1', closedAt: new Date(now - 1).toISOString(), pnlUsdt: -2 },
      ],
      now,
    );

    expect(ledger.snapshot(TEST_PROBE, now)).toMatchObject({
      tradesToday: 0,
      consecutiveLosses: 0,
    });
    expect(ledger.snapshot('MICRO_BURST', now)).toMatchObject({
      tradesToday: 0,
      consecutiveLosses: 1,
    });
    expect(ledger.timeSinceLastLossMs('MICRO_BURST', now)).toBe(1);
  });

  it('deduplicates reconstructed closes by trade id', () => {
    const ledger = new StrategyRiskLedger();
    const closedAt = new Date(Date.UTC(2026, 7, 26, 12)).toISOString();
    const outcome = { tradeId: 'MICRO-BURST-1', closedAt, pnlUsdt: -1 };

    ledger.restoreClosedOutcomes([outcome, outcome], Date.parse(closedAt));

    expect(ledger.snapshot('MICRO_BURST', Date.parse(closedAt)).consecutiveLosses).toBe(1);
  });

  it('restores daily opens without treating closed outcomes as opens', () => {
    const now = Date.UTC(2026, 7, 26, 12);
    const ledger = new StrategyRiskLedger();
    ledger.recordOpen(TEST_PROBE, now);
    const persisted = ledger.dailyState(now);

    const restarted = new StrategyRiskLedger();
    restarted.restoreClosedOutcomes([], now);
    restarted.restoreDailyState(persisted, now);

    expect(restarted.snapshot(TEST_PROBE, now).tradesToday).toBe(1);
    expect(restarted.snapshot('MICRO_BURST', now).tradesToday).toBe(0);
  });

  it('does not restore a daily bucket from a different day', () => {
    const now = Date.UTC(2026, 7, 26, 12);
    const ledger = new StrategyRiskLedger();
    ledger.restoreDailyState(
      { dayKey: Math.floor((now - 86400000) / 86400000), strategyTradesToday: { [TEST_PROBE]: 3 } },
      now,
    );

    expect(ledger.snapshot(TEST_PROBE, now).tradesToday).toBe(0);
  });
});
