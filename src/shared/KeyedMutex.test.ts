import { describe, expect, it } from 'vitest';
import { KeyedMutex } from './KeyedMutex';

describe('KeyedMutex', () => {
  it('locks per key: a busy key never blocks another key', () => {
    const mutex = new KeyedMutex();
    const btc = mutex.tryAcquire('BTCUSDT');
    expect(btc).not.toBeNull();
    expect(mutex.tryAcquire('BTCUSDT')).toBeNull();
    const eth = mutex.tryAcquire('ETHUSDT');
    expect(eth).not.toBeNull();
    expect(mutex.lockedKeys().sort()).toEqual(['BTCUSDT', 'ETHUSDT']);
    btc!();
    expect(mutex.isLocked('BTCUSDT')).toBe(false);
    expect(mutex.isLocked('ETHUSDT')).toBe(true);
  });

  it('release is idempotent and does not free a later holder', () => {
    const mutex = new KeyedMutex();
    const first = mutex.tryAcquire('A')!;
    first();
    const second = mutex.tryAcquire('A')!;
    first();
    expect(mutex.isLocked('A')).toBe(true);
    second();
    expect(mutex.isLocked('A')).toBe(false);
  });

  it('runExclusive serializes the same key in arrival order', async () => {
    const mutex = new KeyedMutex();
    const order: string[] = [];
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => (unblock = resolve));
    const first = mutex.runExclusive('A', async () => {
      order.push('first:start');
      await gate;
      order.push('first:end');
    });
    const second = mutex.runExclusive('A', () => order.push('second'));
    const third = mutex.runExclusive('A', () => order.push('third'));
    const other = mutex.runExclusive('B', () => order.push('other'));
    await other;
    expect(order).toEqual(['first:start', 'other']);
    unblock();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['first:start', 'other', 'first:end', 'second', 'third']);
    expect(mutex.isLocked('A')).toBe(false);
  });

  it('releases the key when the operation throws', async () => {
    const mutex = new KeyedMutex();
    await expect(
      mutex.runExclusive('A', () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(mutex.tryAcquire('A')).not.toBeNull();
  });
});
