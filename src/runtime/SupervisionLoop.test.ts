import { describe, expect, it, vi } from 'vitest';
import { SupervisionLoop, type SupervisionLoopDeps } from './SupervisionLoop';
import { RuntimeTasks } from './RuntimeTasks';
import { KeyedMutex } from '../shared/KeyedMutex';
import { testLogger } from '../testing/runtimeFixtures';

function loop(overrides: Partial<SupervisionLoopDeps> = {}) {
  let now = 0;
  const tasks = new RuntimeTasks();
  const locks = new KeyedMutex();
  const deps: SupervisionLoopDeps = {
    symbols: () => ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
    dueSymbols: () => [],
    supervise: vi.fn(async () => undefined),
    adopt: vi.fn(async () => undefined),
    locks,
    tasks,
    logger: testLogger(),
    tickIntervalMs: 1_000,
    adoptionScanIntervalMs: 30_000,
    concurrency: 4,
    now: () => now,
    ...overrides,
  };
  return {
    loop: new SupervisionLoop(deps),
    deps,
    tasks,
    locks,
    advance: (ms: number) => (now += ms),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('SupervisionLoop', () => {
  it("a slow symbol's management never blocks another symbol's exit evaluation", async () => {
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
    const passes: Record<string, number> = { BTCUSDT: 0, ETHUSDT: 0 };
    const { loop: subject, advance } = loop({
      dueSymbols: () => ['BTCUSDT', 'ETHUSDT'],
      supervise: async (symbol) => {
        passes[symbol]++;
        if (symbol === 'BTCUSDT') await slow;
      },
    });
    for (let tick = 0; tick < 5; tick++) {
      subject.tick();
      await flush();
      advance(1_000);
    }
    expect(passes.BTCUSDT).toBe(1); // still running its first pass
    expect(passes.ETHUSDT).toBe(5); // evaluated on every tick regardless
    expect(subject.health().inFlight).toEqual(['BTCUSDT']);
    releaseSlow();
    await flush();
    subject.tick();
    await flush();
    expect(passes.BTCUSDT).toBe(2);
  });

  it('supervises only symbols with open positions and scans flat ones for adoption on a slower cadence', async () => {
    const { loop: subject, deps, advance } = loop({ dueSymbols: () => ['ETHUSDT'] });
    expect(subject.tick()).toEqual({ supervised: ['ETHUSDT'], adopted: ['BTCUSDT', 'SOLUSDT'] });
    await flush();
    advance(1_000);
    expect(subject.tick()).toEqual({ supervised: ['ETHUSDT'], adopted: [] });
    await flush();
    advance(30_000);
    expect(subject.tick().adopted).toEqual(['BTCUSDT', 'SOLUSDT']);
    expect(deps.supervise).toHaveBeenCalledTimes(3);
    expect(deps.adopt).not.toHaveBeenCalledWith('ETHUSDT');
  });

  it('bounds concurrency and carries pending adoption scans to later ticks', async () => {
    const gates: (() => void)[] = [];
    const { loop: subject } = loop({
      concurrency: 2,
      adopt: () => new Promise<void>((resolve) => gates.push(resolve)),
    });
    expect(subject.tick().adopted).toEqual(['BTCUSDT', 'ETHUSDT']);
    expect(subject.tick().adopted).toEqual([]);
    gates.splice(0).forEach((release) => release());
    await flush();
    expect(subject.tick().adopted).toEqual(['SOLUSDT']);
  });

  it('skips a symbol whose lock is held by an in-flight entry', () => {
    const { loop: subject, locks } = loop({ dueSymbols: () => ['ETHUSDT', 'BTCUSDT'] });
    const release = locks.tryAcquire('ETHUSDT')!;
    expect(subject.tick().supervised).toEqual(['BTCUSDT']);
    release();
  });

  it('starts no new work once shutdown begins', () => {
    const { loop: subject, tasks } = loop({ dueSymbols: () => ['ETHUSDT'] });
    tasks.stopping = true;
    expect(subject.tick()).toEqual({ supervised: [], adopted: [] });
  });

  it('run() ticks until stopped', async () => {
    const onTick = vi.fn();
    const { loop: subject } = loop({ onTick, sleep: async () => flush() as Promise<void> });
    const running = subject.run();
    await flush();
    await flush();
    subject.stop();
    await running;
    expect(onTick.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('supervises a symbol immediately on a stream signal, or at the next tick when busy', async () => {
    const { loop: subject, deps, locks } = loop();
    expect(subject.requestSupervision('ETHUSDT')).toBe(true);
    await flush();
    expect(deps.supervise).toHaveBeenCalledExactlyOnceWith('ETHUSDT');
    const release = locks.tryAcquire('SOLUSDT')!;
    expect(subject.requestSupervision('SOLUSDT')).toBe(false);
    release();
    subject.tick();
    await flush();
    expect(deps.supervise).toHaveBeenLastCalledWith('SOLUSDT');
    // Delivered once: not repeated on later ticks once it ran.
    subject.tick();
    await flush();
    expect(vi.mocked(deps.supervise).mock.calls.filter(([s]) => s === 'SOLUSDT')).toHaveLength(1);
  });
});
