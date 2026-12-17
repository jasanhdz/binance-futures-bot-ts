import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, describe, expect, it } from 'vitest';
import { MicroBurstOutcomeTracker } from './MicroBurstOutcomeTracker';
import { MicroBurstOutcomeJournal } from './MicroBurstOutcomeJournal';
import { type ShadowSignalSnapshot } from './MicroBurstOutcomeTypes';
import { freezeSignalSnapshot } from './MicroBurstOutcomeEngine';

const ROOT = fs.mkdtempSync(path.join(tmpdir(), 'micro-outcome-retention-'));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function signal(id: string, signalAtMs: number, symbol = 'BTCUSDT'): ShadowSignalSnapshot {
  return freezeSignalSnapshot({
    shadowSignalId: id,
    strategyId: 'MICRO_BURST',
    strategyVersion: 'test',
    codeCommitSha: 'UNCOMMITTED',
    configHash: 'default',
    symbol,
    side: 'LONG',
    signalAtMs,
    marketPriceAtSignal: 100,
    referencePriceSource: 'MARK_PRICE',
    structuralStopPrice: 99,
    destinationPrice: 101,
    support: 99.5,
    resistance: 101.5,
    roomToTargetBps: 100,
    riskToInvalidationBps: 100,
    rewardRisk: 1,
    momentum: { direction: 'LONG', strength: 0.7, continuationScore: 0.6 },
    book: {
      status: 'HEALTHY',
      ageMs: 100,
      imbalance: 0.6,
      imbalanceSlope: 0.02,
      temporalAbsorption: false,
      temporalSweep: false,
    },
    tradeFlow: { buyTakerVolume: 1, sellTakerVolume: 1, netTakerFlow: 0, sampleCount: 2 },
    btc: {
      status: 'HEALTHY',
      ageMs: 50,
      ret1m: 0,
      ret3m: 0,
      ret5m: 0,
      acceleration: 0,
      direction: 'LONG',
      conflict: false,
    },
    confidence: 0.8,
    leverageTier: 'HIGH_CONFIRMATION',
    leverage: 10,
    positionFraction: 0.05,
    microRegime: 'RANGING',
  });
}

function tracker(name: string) {
  let now = 1_000_000;
  const journal = new MicroBurstOutcomeJournal(path.join(ROOT, name));
  const instance = new MicroBurstOutcomeTracker({
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    clock: { now: () => now },
    journal,
  });
  let tradeId = 0;
  const trade = (eventTime: number, symbol = 'BTCUSDT') => {
    now = eventTime;
    instance.processTradeEvent({
      eventTime,
      price: 100,
      symbol,
      quantity: 1,
      aggregateTradeId: ++tradeId,
    });
  };
  return { instance, journal, trade };
}

describe('MicroBurstOutcomeTracker retention', () => {
  it('keeps signal, episode and completed-id state bounded over many completed signals', () => {
    const { instance, trade } = tracker('bounded');
    for (let index = 0; index < 300; index++) {
      const at = 1_000_000 + index * 600_000;
      trade(at - 1);
      instance.trackSignal(signal(`s-${index}`, at));
      trade(at + 300_001);
    }
    expect(instance.getHealth().completedOutcomes).toBe(300);
    const counts = instance.getRetentionCounts();
    expect(counts.pending).toBe(0);
    expect(counts.knownSignals).toBeLessThanOrEqual(2);
    expect(counts.episodes).toBeLessThanOrEqual(2);
    // One hour of signal time at one signal per 10 minutes.
    expect(counts.completedIds).toBeLessThanOrEqual(7);
  });

  it('keeps chained signals in one episode while pruning only closed episodes', () => {
    const { instance, journal, trade } = tracker('chain');
    // Each signal starts within the previous one's window: one connected episode even though
    // the first signal's own window ends long before the last signal.
    const chain = [0, 200_000, 400_000, 600_000, 800_000].map((offset) => 1_000_000 + offset);
    for (const [index, at] of chain.entries()) {
      trade(at - 1);
      instance.trackSignal(signal(`chain-${index}`, at));
    }
    trade(chain[chain.length - 1] + 300_001);
    expect(instance.getHealth().completedOutcomes).toBe(chain.length);
    const episodeIds = new Set(journal.loadAll().map((record) => record.episodeId));
    expect(episodeIds.size).toBe(1);

    // A much later signal closes the chain's episode, which is then forgotten.
    const later = chain[chain.length - 1] + 2 * 3_600_000;
    trade(later - 1);
    instance.trackSignal(signal('later', later));
    expect(instance.getRetentionCounts().knownSignals).toBe(1);
    expect(instance.getRetentionCounts().episodes).toBe(1);
  });

  it('never prunes an episode that still has a pending signal', () => {
    const { instance } = tracker('pending');
    instance.trackSignal(signal('old-pending', 1_000_000));
    // No trades arrive for the old signal's symbol, so it stays pending.
    instance.trackSignal(signal('newer', 1_000_000 + 3_600_000));
    expect(instance.getPendingIds()).toContain('old-pending');
    expect(instance.getRetentionCounts().knownSignals).toBe(2);
  });
});
