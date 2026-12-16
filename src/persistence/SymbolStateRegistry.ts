import type { StateStore } from './StateStore';

/**
 * Per-symbol state stores, created on first use and cached. Falls back to the
 * global store when the backing store has no per-symbol scoping (unit fixtures).
 */
export class SymbolStateRegistry {
  private readonly stores = new Map<string, StateStore>();

  constructor(readonly global: StateStore) {}

  static normalize(symbol: string): string {
    return String(symbol || '')
      .trim()
      .toUpperCase();
  }

  forSymbol(symbol: string): StateStore {
    const normalized = SymbolStateRegistry.normalize(symbol);
    const cached = this.stores.get(normalized);
    if (cached) return cached;
    const scopedFactory = this.global.forSymbol;
    if (typeof scopedFactory !== 'function') return this.global;
    const scoped = scopedFactory.call(this.global, normalized);
    this.stores.set(normalized, scoped);
    return scoped;
  }

  /** Replaces the cached store of a symbol (restart fixtures, tests). */
  register(symbol: string, store: StateStore): void {
    this.stores.set(SymbolStateRegistry.normalize(symbol), store);
  }

  /** Symbol stores created so far, as [symbol, store] pairs. */
  entries(): [string, StateStore][] {
    return [...this.stores];
  }

  /** Global store plus every cached symbol store, deduplicated. */
  allStores(): StateStore[] {
    return [...new Set([this.global, ...this.stores.values()])];
  }

  /** Symbols whose persisted state holds a position (or a recovering entry). */
  openSymbols(): string[] {
    return this.entries()
      .filter(([, store]) => store.get().mode !== 'IDLE')
      .map(([symbol]) => symbol);
  }
}
