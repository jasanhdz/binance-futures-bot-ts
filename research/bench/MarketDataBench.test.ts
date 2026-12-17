import { describe, expect, it } from 'vitest';
import { runMarketDataBench } from './MarketDataBench';
import { summarizeCpuProfile } from './summarizeCpuProfile';

describe('market-data replay benchmark', () => {
  it('replays a short synthetic session with healthy, bounded books', async () => {
    const result = await runMarketDataBench({
      symbols: 2,
      minutes: 0.5,
      evaluationIntervalMs: 5_000,
      signalIntervalMs: 10_000,
      bookMaxLevelsPerSide: 200,
    });
    expect(result.diffsApplied).toBe(2 * 30 * 10);
    expect(result.tradesApplied).toBeGreaterThan(0);
    expect(result.evaluations).toBeGreaterThan(0);
    expect(result.signalsTracked).toBeGreaterThan(0);
    expect(result.unhealthyBooks).toBe(0);
    expect(result.maxBookLevelsPerSide).toBeLessThanOrEqual(250);
    expect(result.generatorBookLevelsPerSide).toBeGreaterThan(result.maxBookLevelsPerSide);
  });

  it('summarizes self time per function from a V8 cpu profile', () => {
    const rows = summarizeCpuProfile({
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 } },
        { id: 2, callFrame: { functionName: 'hot', url: '/x/src/a.ts', lineNumber: 9 } },
        { id: 3, callFrame: { functionName: 'cold', url: '/x/src/b.ts', lineNumber: 0 } },
      ],
      startTime: 0,
      endTime: 4_000,
      samples: [2, 2, 3, 2],
      timeDeltas: [1_000, 1_000, 1_000, 1_000],
    });
    expect(rows[0]).toEqual({ name: 'hot src/a.ts:10', selfMs: 3, selfPct: 75 });
    expect(rows[1]).toEqual({ name: 'cold src/b.ts:1', selfMs: 1, selfPct: 25 });
  });
});
