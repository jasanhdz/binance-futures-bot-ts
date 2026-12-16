import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { MicroBurstNetLossLedger } from './MicroBurstNetLossLedger';
import {
  reconcileMicroBurstSettlement,
  type MicroBurstSettlementEvidence,
  type MicroBurstSettlementIdentity,
} from '../../strategies/micro-burst/domain/MicroBurstSettlement';

const now = 100_000;
const dirs: string[] = [];
const ledgers: MicroBurstNetLossLedger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) {
    try {
      ledger.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function settlement(
  index = 1,
  net = -1,
  side: 'LONG' | 'SHORT' = 'LONG',
): {
  identity: MicroBurstSettlementIdentity;
  evidence: MicroBurstSettlementEvidence;
} {
  const identity: MicroBurstSettlementIdentity = {
    tradeId: `MICRO-BURST-${index}`,
    episodeId: `episode-${index}`,
    symbol: 'ETHUSDT',
    side,
    policyVersion: 'MICRO',
    configHash: `sha256:${'a'.repeat(64)}`,
    codeCommitSha: 'b'.repeat(40),
    entryOrderId: `entry-${index}`,
    closeOrderIds: [`close-${index}`],
    quantity: 1,
    openedAtMs: index * 100,
    closedAtMs: index * 100 + 50,
  };
  return {
    identity,
    evidence: {
      source: 'BINANCE_EXACT_ORDERS_TRADES_AND_INCOME_V1',
      observedAtMs: now,
      fillsComplete: true,
      fundingComplete: true,
      fundingFromMs: identity.openedAtMs,
      fundingThroughMs: identity.closedAtMs,
      exactOrdersFilledAndPositionFlat: true,
      fills: [
        {
          id: `opening-fill-${index}`,
          orderId: identity.entryOrderId,
          symbol: identity.symbol,
          side: side === 'LONG' ? 'BUY' : 'SELL',
          quantity: 1,
          price: 100,
          eventTimeMs: identity.openedAtMs,
          realizedPnlUsdt: 0,
          commission: 0.1,
          commissionAsset: 'USDT',
        },
        {
          id: `closing-fill-${index}`,
          orderId: identity.closeOrderIds[0],
          symbol: identity.symbol,
          side: side === 'LONG' ? 'SELL' : 'BUY',
          quantity: 1,
          price: 101,
          eventTimeMs: identity.closedAtMs,
          realizedPnlUsdt: net + 0.25,
          commission: 0.1,
          commissionAsset: 'USDT',
        },
      ],
      funding: [
        {
          id: `funding-${index}`,
          tradeId: identity.tradeId,
          symbol: identity.symbol,
          asset: 'USDT',
          amount: -0.05,
          eventTimeMs: identity.openedAtMs + 1,
        },
      ],
    },
  };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'micro-net-loss-'));
  dirs.push(dir);
  const databasePath = join(dir, 'critical.sqlite');
  const options = {
    databasePath,
    account: 'fixture-account',
    environment: 'SIMULATED',
    now: () => now,
  };
  const reopen = () => {
    const ledger = new MicroBurstNetLossLedger(options);
    ledgers.push(ledger);
    return ledger;
  };
  const ledger = reopen();
  const reset = (instance: MicroBurstNetLossLedger, reason = 'Explicit synthetic operator reset') =>
    instance.resetLossHalt({ reason, actor: 'test-operator' });
  return { ledger, reopen, reset, options };
}

describe('Micro net settlement economics', () => {
  it.each(['LONG', 'SHORT'] as const)('includes %s opening/closing fees and funding', (side) => {
    const { identity, evidence } = settlement(1, -1, side);
    expect(reconcileMicroBurstSettlement(identity, evidence)).toEqual({
      status: 'VERIFIED',
      grossPnlUsdt: -0.75,
      commissionsUsdt: 0.2,
      fundingUsdt: -0.05,
      netPnlUsdt: -1,
    });
  });
  it.each(['fillsComplete', 'fundingComplete', 'exactOrdersFilledAndPositionFlat'] as const)(
    'does not label missing %s as zero',
    (field) => {
      const { identity, evidence } = settlement();
      evidence[field] = false;
      expect(reconcileMicroBurstSettlement(identity, evidence)).toMatchObject({
        status: 'UNVERIFIED',
        netPnlUsdt: null,
      });
    },
  );
  it.each([
    'missing-open',
    'partial-close',
    'duplicate-fill',
    'foreign-order',
    'unknown-fee',
    'nonfinite',
    'funding-gap',
    'foreign-funding',
    'duplicate-funding',
    'future-fill',
  ])('rejects %s evidence', (fault) => {
    const { identity, evidence } = settlement();
    if (fault === 'missing-open') evidence.fills.shift();
    if (fault === 'partial-close') evidence.fills[1].quantity = 0.5;
    if (fault === 'duplicate-fill') evidence.fills.push(evidence.fills[0]);
    if (fault === 'foreign-order') evidence.fills[1].orderId = 'manual';
    if (fault === 'unknown-fee') evidence.fills[0].commissionAsset = 'BNB';
    if (fault === 'nonfinite') evidence.fills[0].commission = NaN;
    if (fault === 'funding-gap') evidence.fundingThroughMs -= 1;
    if (fault === 'foreign-funding') evidence.funding[0].tradeId = 'manual';
    if (fault === 'duplicate-funding') evidence.funding.push(evidence.funding[0]);
    if (fault === 'future-fill') evidence.fills[1].eventTimeMs += 1;
    expect(reconcileMicroBurstSettlement(identity, evidence)).toMatchObject({
      status: 'UNVERIFIED',
      netPnlUsdt: null,
    });
  });
});

describe('Micro durable three-net-loss latch', () => {
  it.each([0, 3])(
    'opens the persisted legacy (signed-era) identity without resetting revision, commands or %s losses',
    (losses) => {
      const f = fixture();
      for (let i = 1; i <= losses; i++) {
        const trade = settlement(i);
        f.ledger.observe(trade.identity, trade.evidence);
      }
      const before = f.ledger.snapshot();
      f.ledger.close();
      const db = new Database(f.options.databasePath);
      const identity = JSON.parse(
        (
          db.prepare('SELECT identity FROM micro_loss_meta WHERE id = 1').get() as {
            identity: string;
          }
        ).identity,
      );
      identity[3] = 'MICRO_BURST_V1';
      identity[4] = 'CONTEXTUAL_V3';
      // Older builds also stored an operator public-key fingerprint; it is ignored now.
      identity[6] = 'ab'.repeat(32);
      const legacy = JSON.stringify(identity);
      db.prepare('UPDATE micro_loss_meta SET identity = ? WHERE id = 1').run(legacy);
      const commands = db.prepare('SELECT * FROM micro_loss_commands').all();
      db.close();
      const restored = f.reopen();
      expect(restored.snapshot()).toEqual(before);
      if (losses === 3)
        expect(restored.snapshot().blockedReason).toBe('MICRO_THREE_NET_LOSSES_LATCHED');
      restored.close();
      const observed = new Database(f.options.databasePath, { readonly: true });
      expect(observed.prepare('SELECT identity FROM micro_loss_meta WHERE id = 1').get()).toEqual({
        identity: legacy,
      });
      expect(observed.prepare('SELECT * FROM micro_loss_commands').all()).toEqual(commands);
      observed.close();
      expect(() => new MicroBurstNetLossLedger({ ...f.options, account: 'other' })).toThrow(
        'SCOPE_MISMATCH',
      );
    },
  );
  it('initializes automatically and only an explicit reset (not a restart or a win) releases a halt', () => {
    const f = fixture();
    expect(f.ledger.snapshot()).toMatchObject({ initialized: true, epoch: 1, blockedReason: null });
    for (let i = 1; i <= 3; i++) {
      const trade = settlement(i);
      f.ledger.observe(trade.identity, trade.evidence);
    }
    expect(f.ledger.snapshot()).toMatchObject({ consecutiveLosses: 3, halted: true });
    f.ledger.close();
    const restored = f.reopen();
    expect(restored.snapshot().blockedReason).toBe('MICRO_THREE_NET_LOSSES_LATCHED');
    const win = settlement(4, 1);
    restored.observe(win.identity, win.evidence);
    expect(restored.snapshot()).toMatchObject({ consecutiveLosses: 0, halted: true });
    expect(f.reset(restored)).toMatchObject({ cleared: true, after: { halted: false, epoch: 2 } });
    expect(restored.snapshot()).toMatchObject({ halted: false, consecutiveLosses: 0, epoch: 2 });
    expect(f.reset(restored).cleared).toBe(false);
  });

  it('counts net losses even when gross PnL is positive, deduplicates, and treats zero as no win', () => {
    const f = fixture();
    const trade = settlement(1, -0.125);
    expect(trade.evidence.fills[1].realizedPnlUsdt).toBeGreaterThan(0);
    f.ledger.observe(trade.identity, trade.evidence);
    const revision = f.ledger.snapshot().revision;
    f.ledger.observe(trade.identity, trade.evidence);
    expect(f.ledger.snapshot()).toMatchObject({ consecutiveLosses: 1, revision });
    trade.evidence.observedAtMs -= 1;
    trade.evidence.fills.reverse();
    f.ledger.observe(trade.identity, trade.evidence);
    expect(f.ledger.snapshot()).toMatchObject({
      consecutiveLosses: 1,
      revision,
      pendingSettlements: 0,
    });
    const zero = settlement(2);
    zero.evidence.fills[1].realizedPnlUsdt = 0;
    zero.evidence.fills.forEach((fill) => {
      fill.commission = 0;
    });
    zero.evidence.funding = [];
    f.ledger.observe(zero.identity, zero.evidence);
    expect(f.ledger.snapshot().consecutiveLosses).toBe(1);
    const win = settlement(3, 1);
    f.ledger.observe(win.identity, win.evidence);
    expect(f.ledger.snapshot()).toMatchObject({ consecutiveLosses: 0, halted: false });
  });

  it('persists unknown/nonfinite accounting; a reset clears the halt but pending evidence still blocks', () => {
    const f = fixture();
    for (let i = 1; i <= 3; i++) {
      const t = settlement(i);
      f.ledger.observe(t.identity, t.evidence);
    }
    const unknown = settlement(4);
    unknown.evidence.fills[0].commission = NaN;
    expect(f.ledger.observe(unknown.identity, unknown.evidence).netPnlUsdt).toBeNull();
    f.ledger.close();
    const restored = f.reopen();
    expect(restored.snapshot()).toMatchObject({ halted: true, pendingSettlements: 1 });
    expect(f.reset(restored).cleared).toBe(true);
    expect(restored.snapshot()).toMatchObject({
      halted: false,
      blockedReason: 'MICRO_NET_SETTLEMENT_PENDING',
    });
    const fixed = settlement(4);
    restored.observe(fixed.identity, fixed.evidence);
    expect(restored.snapshot()).toMatchObject({ pendingSettlements: 0, blockedReason: null });
  });

  it('replays event-time chronology and keeps the halt latched across midnight', () => {
    const f = fixture();
    for (const index of [3, 1, 2]) {
      const t = settlement(index);
      f.ledger.observe(t.identity, t.evidence);
    }
    expect(f.ledger.snapshot()).toMatchObject({ consecutiveLosses: 3, halted: true });
    f.ledger.close();
    const nextDay = new MicroBurstNetLossLedger({ ...f.options, now: () => now + 86_400_000 });
    ledgers.push(nextDay);
    // The daily streak counter rolls over; the halt itself waits for an explicit reset.
    expect(nextDay.snapshot()).toMatchObject({
      consecutiveLosses: 0,
      halted: true,
      blockedReason: 'MICRO_THREE_NET_LOSSES_LATCHED',
    });
    expect(f.reset(nextDay).cleared).toBe(true);
    expect(nextDay.snapshot()).toMatchObject({ halted: false, blockedReason: null });
  });

  it('carries pending evidence across midnight and attributes late confirmation to the close day', () => {
    const f = fixture();
    const pending = settlement(1);
    f.ledger.observe(pending.identity);
    f.ledger.close();
    const nextDay = new MicroBurstNetLossLedger({ ...f.options, now: () => now + 86_400_000 });
    ledgers.push(nextDay);
    expect(nextDay.snapshot()).toMatchObject({
      consecutiveLosses: 0,
      halted: false,
      pendingSettlements: 1,
      blockedReason: 'MICRO_NET_SETTLEMENT_PENDING',
    });
    nextDay.observe(pending.identity, pending.evidence);
    expect(nextDay.snapshot()).toMatchObject({
      consecutiveLosses: 0,
      pendingSettlements: 0,
      blockedReason: null,
    });
    nextDay.close();
    const rollback = f.reopen();
    expect(rollback.snapshot().blockedReason).toBe('MICRO_NET_LOSS_CLOCK_INVALID');
  });

  it('does not let a late previous-day settlement release the current-day pause', () => {
    const f = fixture();
    f.ledger.close();
    const nextDay = new MicroBurstNetLossLedger({ ...f.options, now: () => now + 86_400_000 });
    ledgers.push(nextDay);
    for (let index = 1; index <= 3; index++) {
      const t = settlement(index);
      t.identity.openedAtMs += 86_400_000;
      t.identity.closedAtMs += 86_400_000;
      t.evidence.observedAtMs += 86_400_000;
      t.evidence.fundingFromMs += 86_400_000;
      t.evidence.fundingThroughMs += 86_400_000;
      for (const fill of t.evidence.fills) fill.eventTimeMs += 86_400_000;
      for (const funding of t.evidence.funding) funding.eventTimeMs += 86_400_000;
      nextDay.observe(t.identity, t.evidence);
    }
    const oldWin = settlement(4, 1);
    nextDay.observe(oldWin.identity, oldWin.evidence);
    expect(nextDay.snapshot()).toMatchObject({ consecutiveLosses: 3, halted: true });
  });

  it('uses the final closing fill date, not the later local flat-observation date', () => {
    const f = fixture();
    f.ledger.close();
    const nextDay = new MicroBurstNetLossLedger({ ...f.options, now: () => now + 86_400_000 });
    ledgers.push(nextDay);
    const old = settlement(1);
    old.identity.closedAtMs += 86_400_000;
    old.evidence.observedAtMs += 86_400_000;
    old.evidence.fundingThroughMs = old.identity.closedAtMs;
    nextDay.observe(old.identity, old.evidence);
    expect(nextDay.snapshot()).toMatchObject({ consecutiveLosses: 0, pendingSettlements: 0 });
  });

  it('migrates an existing calendarless ledger without rewriting history, the halt or pending evidence', () => {
    const f = fixture();
    for (let i = 1; i <= 3; i++) {
      const t = settlement(i);
      f.ledger.observe(t.identity, t.evidence);
    }
    const unknown = settlement(4);
    f.ledger.observe(unknown.identity);
    const before = f.ledger.snapshot();
    f.ledger.close();
    const db = new Database(f.options.databasePath);
    db.exec('DROP TABLE micro_loss_calendar; DROP TABLE micro_loss_rollovers');
    const commands = db.prepare('SELECT * FROM micro_loss_commands').all();
    const trades = db.prepare('SELECT * FROM micro_loss_trades').all();
    db.close();
    const migrated = new MicroBurstNetLossLedger({ ...f.options, now: () => now + 86_400_000 });
    ledgers.push(migrated);
    expect(migrated.snapshot()).toMatchObject({
      revision: before.revision + 1,
      epoch: before.epoch,
      halted: true,
      consecutiveLosses: 0,
      pendingSettlements: 1,
      blockedReason: 'MICRO_THREE_NET_LOSSES_LATCHED',
    });
    migrated.close();
    const audit = new Database(f.options.databasePath, { readonly: true });
    expect(audit.prepare('SELECT * FROM micro_loss_commands').all()).toEqual(commands);
    expect(audit.prepare('SELECT * FROM micro_loss_trades').all()).toEqual(trades);
    expect(audit.prepare('SELECT * FROM micro_loss_rollovers').all()).toHaveLength(1);
    audit.close();
  });

  it('rolls daily counters over at exactly 00:00 UTC without releasing the halt', () => {
    const f = fixture();
    for (let i = 1; i <= 3; i++) {
      const t = settlement(i);
      f.ledger.observe(t.identity, t.evidence);
    }
    f.ledger.close();
    let clock = 86_400_000 - 1;
    const running = new MicroBurstNetLossLedger({ ...f.options, now: () => clock });
    ledgers.push(running);
    expect(running.snapshot().halted).toBe(true);
    clock++;
    expect(running.snapshot()).toMatchObject({ halted: true, consecutiveLosses: 0, epoch: 1 });
    running.close();
    const restored = new MicroBurstNetLossLedger({ ...f.options, now: () => clock });
    ledgers.push(restored);
    expect(restored.snapshot().blockedReason).toBe('MICRO_THREE_NET_LOSSES_LATCHED');
  });

  it.each(['identity', 'cashflows', 'reuse'])('durably quarantines %s conflicts', (fault) => {
    const f = fixture();
    const first = settlement(1);
    f.ledger.observe(first.identity, first.evidence);
    const changed = settlement(fault === 'reuse' ? 2 : 1);
    if (fault === 'identity') changed.identity.configHash = `sha256:${'c'.repeat(64)}`;
    if (fault === 'cashflows') changed.evidence.fills[1].commission += 0.01;
    if (fault === 'reuse') changed.evidence.fills[0].id = first.evidence.fills[0].id;
    expect(f.ledger.observe(changed.identity, changed.evidence).netPnlUsdt).toBeNull();
    f.ledger.close();
    expect(f.reopen().snapshot().blockedReason).toBe('MICRO_NET_SETTLEMENT_PENDING');
  });

  it('requires a reason to reset and records every operator action in the audit trail', () => {
    const f = fixture();
    for (let i = 1; i <= 3; i++) {
      const t = settlement(i);
      f.ledger.observe(t.identity, t.evidence);
    }
    expect(() => f.ledger.resetLossHalt({ reason: '  ', actor: 'x' })).toThrow('REASON_REQUIRED');
    expect(f.ledger.snapshot().halted).toBe(true);
    f.reset(f.ledger, 'reviewed the three losses');
    expect(f.ledger.commandHistory().map((entry) => entry.action)).toEqual([
      'RESET_LOSS_HALT',
      'INITIALIZE',
    ]);
    expect(f.ledger.commandHistory()[0]).toMatchObject({
      reason: 'reviewed the three losses',
      actor: 'test-operator',
    });
  });

  it('pins account and environment and refuses a missing persisted checkpoint', () => {
    const f = fixture();
    f.ledger.close();
    for (const override of [{ account: 'other' }, { environment: 'other' }])
      expect(() => new MicroBurstNetLossLedger({ ...f.options, ...override })).toThrow(
        'SCOPE_MISMATCH',
      );
    const db = new Database(f.options.databasePath);
    db.exec('DELETE FROM micro_loss_state');
    db.close();
    expect(() => f.reopen()).toThrow('STATE_MISSING');
  });
});
