import type { OrderBookDepthLevel } from './MarketData';

export type OrderBookSideName = 'BID' | 'ASK';

/**
 * One side of a price-level book, bounded to `maxLevels` levels nearest the touch.
 *
 * Levels are stored in parallel arrays sorted worst → best (bids by ascending price, asks by
 * descending price), so the edits that dominate a depth stream — near the touch — splice the
 * tail of the array, and reading the top N levels is O(N) with no sort.
 *
 * Trimming is amortized: the side may grow to `maxLevels + slack` and is then cut back to
 * `maxLevels` in one splice, dropping the levels farthest from the touch. Everything at or
 * beyond the farthest dropped price becomes unknown (`boundaryKey`): later inserts there are
 * ignored, and `knownLevelCount()` reports how many levels remain strictly inside the known
 * region, so the owner can resynchronize before the consumed depth is affected. A truncated
 * REST snapshot sets the same boundary at its farthest level.
 */
export class OrderBookSide {
  /** Sort key: price for bids, -price for asks; ascending, best level last. */
  private keys: number[] = [];
  private qtys: number[] = [];
  /** Keys <= boundaryKey are outside the known region. */
  private boundaryKey = Number.NEGATIVE_INFINITY;
  private readonly slack: number;

  constructor(
    readonly side: OrderBookSideName,
    readonly maxLevels: number,
  ) {
    if (!Number.isSafeInteger(maxLevels) || maxLevels < 1)
      throw new Error('maxLevels must be a positive integer');
    this.slack = Math.max(16, Math.ceil(maxLevels / 4));
  }

  get size(): number {
    return this.keys.length;
  }

  clear(): void {
    this.keys = [];
    this.qtys = [];
    this.boundaryKey = Number.NEGATIVE_INFINITY;
  }

  /**
   * Replace the side with snapshot levels (qty > 0). `truncated` marks a snapshot that hit its
   * level limit, so prices beyond its farthest level are unknown.
   */
  load(levels: readonly OrderBookDepthLevel[], truncated: boolean): void {
    const merged = new Map<number, number>();
    for (const level of levels) if (level.qty > 0) merged.set(this.key(level.price), level.qty);
    const sorted = [...merged.entries()].sort((a, b) => a[0] - b[0]);
    this.keys = sorted.map(([key]) => key);
    this.qtys = sorted.map(([, qty]) => qty);
    this.boundaryKey = truncated && this.keys.length > 0 ? this.keys[0] : Number.NEGATIVE_INFINITY;
    this.trim();
  }

  /** Apply an absolute level update; qty 0 deletes the level. */
  set(price: number, qty: number): void {
    const key = this.key(price);
    const index = this.lowerBound(key);
    if (index < this.keys.length && this.keys[index] === key) {
      if (qty === 0) {
        this.keys.splice(index, 1);
        this.qtys.splice(index, 1);
      } else {
        this.qtys[index] = qty;
      }
      return;
    }
    if (qty === 0 || key <= this.boundaryKey) return;
    if (index === this.keys.length) {
      this.keys.push(key);
      this.qtys.push(qty);
    } else {
      this.keys.splice(index, 0, key);
      this.qtys.splice(index, 0, qty);
    }
  }

  /** Amortized bound: cut back to maxLevels only once the slack is exhausted. */
  trimIfNeeded(): void {
    if (this.keys.length > this.maxLevels + this.slack) this.trim();
  }

  /** Levels strictly inside the known region (all levels when nothing was trimmed). */
  knownLevelCount(): number {
    if (this.boundaryKey === Number.NEGATIVE_INFINITY) return this.keys.length;
    return this.keys.length - this.upperBound(this.boundaryKey);
  }

  /**
   * True when the best `depth` levels are all inside the known region: always for a side that
   * was never truncated (a thin book is complete), otherwise only with `depth` known levels.
   */
  hasKnownDepth(depth: number): boolean {
    return this.boundaryKey === Number.NEGATIVE_INFINITY || this.knownLevelCount() >= depth;
  }

  bestPrice(): number | null {
    const last = this.keys.length - 1;
    return last >= 0 ? this.price(this.keys[last]) : null;
  }

  bestQty(): number {
    return this.qtys[this.qtys.length - 1] ?? 0;
  }

  /** Best `count` levels, best first. */
  top(count: number): OrderBookDepthLevel[] {
    const levels: OrderBookDepthLevel[] = [];
    const end = Math.max(0, this.keys.length - count);
    for (let index = this.keys.length - 1; index >= end; index--)
      levels.push({ price: this.price(this.keys[index]), qty: this.qtys[index] });
    return levels;
  }

  /** Sum of the best `count` quantities. */
  topQty(count: number): number {
    let total = 0;
    const end = Math.max(0, this.qtys.length - count);
    for (let index = this.qtys.length - 1; index >= end; index--) total += this.qtys[index];
    return total;
  }

  private trim(): void {
    const remove = this.keys.length - this.maxLevels;
    if (remove <= 0) return;
    this.boundaryKey = Math.max(this.boundaryKey, this.keys[remove - 1]);
    this.keys.splice(0, remove);
    this.qtys.splice(0, remove);
  }

  private key(price: number): number {
    return this.side === 'BID' ? price : -price;
  }

  private price(key: number): number {
    return this.side === 'BID' ? key : -key;
  }

  /** First index with keys[index] >= key. */
  private lowerBound(key: number): number {
    let low = 0;
    let high = this.keys.length;
    // Most edits are at the touch: check the tail before bisecting.
    if (high > 0 && this.keys[high - 1] < key) return high;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.keys[mid] < key) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /** First index with keys[index] > key. */
  private upperBound(key: number): number {
    let low = 0;
    let high = this.keys.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.keys[mid] <= key) low = mid + 1;
      else high = mid;
    }
    return low;
  }
}
