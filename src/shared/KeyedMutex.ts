/**
 * One lock per key (here: per symbol). Holding the lock for `BTCUSDT` never
 * blocks work on `ETHUSDT`.
 *
 * - `tryAcquire` is non-blocking: it returns a release function, or `null`
 *   when the key is busy (callers skip instead of queueing).
 * - `acquire` / `runExclusive` wait until the key is free (waiters are woken
 *   in arrival order).
 * Release functions are idempotent.
 */
export class KeyedMutex {
  private readonly holders = new Map<string, Promise<void>>();

  isLocked(key: string): boolean {
    return this.holders.has(key);
  }

  lockedKeys(): string[] {
    return [...this.holders.keys()];
  }

  tryAcquire(key: string): (() => void) | null {
    if (this.holders.has(key)) return null;
    let resolve!: () => void;
    const held = new Promise<void>((done) => (resolve = done));
    this.holders.set(key, held);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.holders.get(key) === held) this.holders.delete(key);
      resolve();
    };
  }

  async acquire(key: string): Promise<() => void> {
    for (;;) {
      const release = this.tryAcquire(key);
      if (release) return release;
      await this.holders.get(key);
    }
  }

  async runExclusive<T>(key: string, operation: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire(key);
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
