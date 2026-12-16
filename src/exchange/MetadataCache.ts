/**
 * Long-lived cache of slow-changing venue metadata (exchangeInfo filters,
 * leverage brackets, commission rates, position mode), so none of these REST
 * reads sit on the per-entry hot path. Entries live `execution.metadata_cache_ttl_ms`
 * (default 6 h) and are dropped early when Binance rejects a request with an
 * error that implies the cached value is stale (see `invalidationFor`).
 */

export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; at: number }>();
  private readonly inflight = new Map<string, Promise<V>>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Fresh cached value, or undefined. */
  peek(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.at >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    this.entries.set(key, { value, at: this.now() });
  }

  /** Cached value or one shared load (concurrent callers coalesce). Failed loads are not cached. */
  async get(key: string, load: () => Promise<V>): Promise<V> {
    const cached = this.peek(key);
    if (cached !== undefined) return cached;
    const running = this.inflight.get(key);
    if (running) return running;
    const task = load()
      .then((value) => {
        this.set(key, value);
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  invalidate(key?: string): void {
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
  }

  size(): number {
    return this.entries.size;
  }
}

export type MetadataKind = 'filters' | 'brackets' | 'leverage' | 'positionMode' | 'marginType';

/**
 * Which cached metadata a Binance error code invalidates.
 *  -1111 precision, -1013 filter failure, -4003/-4004/-4005 quantity bounds,
 *  -4013/-4014 price bounds/tick, -4164 min notional, -1121 invalid symbol → filters
 *  -2019 margin insufficient, -2027 max position at leverage, -4028 invalid leverage → brackets + leverage
 *  -4061 / -4059 position side vs mode mismatch → position mode
 *  -4046 / -4047 / -4048 margin type state → margin type
 */
export function invalidationFor(error: unknown): MetadataKind[] {
  const value = error as { code?: unknown; response?: { data?: { code?: unknown } } } | null;
  const code = Number(value?.code ?? value?.response?.data?.code);
  if (!Number.isFinite(code)) return [];
  if ([-1111, -1013, -4003, -4004, -4005, -4013, -4014, -4164, -1121].includes(code))
    return ['filters'];
  if ([-2019, -2027, -4028].includes(code)) return ['brackets', 'leverage'];
  if ([-4061, -4059].includes(code)) return ['positionMode'];
  if ([-4046, -4047, -4048].includes(code)) return ['marginType'];
  return [];
}
