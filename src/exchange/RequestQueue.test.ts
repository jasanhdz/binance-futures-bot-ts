import { describe, expect, it } from 'vitest';
import { RequestQueue } from './RequestQueue';

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe('RequestQueue priority lane', () => {
  it('dispatches orders before waiting reads, FIFO within each lane', async () => {
    const queue = new RequestQueue();
    const log: string[] = [];
    const first = gate();
    const reads = [
      queue.schedule(async () => {
        log.push('read-1:start');
        await first.opened;
        log.push('read-1:end');
      }),
      queue.schedule(async () => void log.push('read-2')),
      queue.schedule(async () => void log.push('read-3')),
    ];
    const orders = [
      queue.schedule(async () => void log.push('order-A'), 'order'),
      queue.schedule(async () => void log.push('order-B'), 'order'),
    ];
    await Promise.all(orders);
    // Orders never wait for the read already in flight, nor for queued reads.
    expect(log).toEqual(['read-1:start', 'order-A', 'order-B']);
    first.open();
    await Promise.all(reads);
    expect(log).toEqual(['read-1:start', 'order-A', 'order-B', 'read-1:end', 'read-2', 'read-3']);
    expect(queue.getMetrics()).toMatchObject({
      dispatched: { order: 2, normal: 3 },
      queued: { order: 0, normal: 0 },
    });
    expect(queue.getMetrics().ordersAheadOfReads).toBeGreaterThan(0);
  });

  it('holds reads while an order is in flight and runs one request per lane', async () => {
    const queue = new RequestQueue();
    const log: string[] = [];
    const order = gate();
    let concurrentReads = 0;
    let maxConcurrentReads = 0;
    const placing = queue.schedule(async () => {
      log.push('order:start');
      await order.opened;
      log.push('order:end');
    }, 'order');
    const reads = [1, 2].map((n) =>
      queue.schedule(async () => {
        concurrentReads++;
        maxConcurrentReads = Math.max(maxConcurrentReads, concurrentReads);
        log.push(`read-${n}`);
        await Promise.resolve();
        concurrentReads--;
      }),
    );
    await Promise.resolve();
    expect(log).toEqual(['order:start']);
    order.open();
    await placing;
    await Promise.all(reads);
    expect(log).toEqual(['order:start', 'order:end', 'read-1', 'read-2']);
    expect(maxConcurrentReads).toBe(1);
  });

  it('propagates task errors without stalling the lane', async () => {
    const queue = new RequestQueue();
    await expect(
      queue.schedule(async () => {
        throw new Error('rejected');
      }, 'order'),
    ).rejects.toThrow('rejected');
    await expect(queue.schedule(async () => 'next', 'order')).resolves.toBe('next');
    await expect(
      queue.schedule(() => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    await expect(queue.schedule(async () => 'read')).resolves.toBe('read');
  });
});
