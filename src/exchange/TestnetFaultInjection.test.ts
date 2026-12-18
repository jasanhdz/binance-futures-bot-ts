import { describe, expect, it, vi } from 'vitest';
import { ServerClock } from './ServerClock';
import { skewedLocalClock } from './TestnetFaultInjection';

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('clock_skew_ms', () => {
  it('skews the local clock and ServerClock measures and cancels the skew', async () => {
    let wall = 1_700_000_000_000;
    const local = skewedLocalClock(2_000, () => wall);
    expect(local()).toBe(wall + 2_000);
    const log = logger();
    const clock = new ServerClock({
      fetchServerTime: async () => {
        wall += 10; // 20 ms round trip, server answers at the midpoint
        const server = wall;
        wall += 10;
        return server;
      },
      intervalMs: 0,
      logger: log,
      localNow: local,
    });
    await clock.start();
    expect(clock.offsetMs).toBe(-2_000);
    expect(clock.now()).toBe(wall);
    expect(log.info).toHaveBeenCalledWith(
      'server_clock_synced',
      expect.objectContaining({ offsetMs: -2_000 }),
    );
  });
});
