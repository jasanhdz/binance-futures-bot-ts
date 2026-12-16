/**
 * Per-symbol entry blocks set after a protective-stop failure
 * (`execution.block_symbol_after_stop_failure_ms`).
 *
 * The durable implementation is the net-loss ledger (SQLite, `micro_symbol_blocks`), so
 * the bot, `npm run risk:reset` and Telegram `/reset_risk` share one mechanism. The
 * in-memory implementation is used only when no ledger exists (no API key: LIVE entries
 * are refused anyway).
 */
import type { Logger } from '../observability/Logger';
import type { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';

export interface SymbolEntryBlock {
  readonly symbol: string;
  readonly blockedAtMs: number;
  readonly blockedUntilMs: number;
  readonly reason: string;
}

export interface SymbolEntryBlocks {
  /** Blocks new entries on `symbol` until `blockedUntilMs` (never shortens an active block). */
  blockSymbol(block: SymbolEntryBlock): void;
  activeSymbolBlock(symbol: string, nowMs: number): SymbolEntryBlock | null;
  activeSymbolBlocks(nowMs: number): SymbolEntryBlock[];
  /** Operator action: lifts every block; returns the symbols that were still blocked. */
  clearSymbolBlocks(input: { reason: string; actor: string; nowMs: number }): string[];
}

export class InMemorySymbolEntryBlocks implements SymbolEntryBlocks {
  private readonly blocks = new Map<string, SymbolEntryBlock>();

  blockSymbol(block: SymbolEntryBlock): void {
    const current = this.blocks.get(block.symbol);
    if (current && current.blockedUntilMs >= block.blockedUntilMs) return;
    this.blocks.set(block.symbol, { ...block });
  }

  activeSymbolBlock(symbol: string, nowMs: number): SymbolEntryBlock | null {
    const block = this.blocks.get(symbol);
    return block && block.blockedUntilMs > nowMs ? { ...block } : null;
  }

  activeSymbolBlocks(nowMs: number): SymbolEntryBlock[] {
    return [...this.blocks.values()]
      .filter((block) => block.blockedUntilMs > nowMs)
      .map((block) => ({ ...block }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol));
  }

  clearSymbolBlocks(input: { nowMs: number }): string[] {
    const cleared = this.activeSymbolBlocks(input.nowMs).map((block) => block.symbol);
    this.blocks.clear();
    return cleared;
  }
}

/**
 * Builds before this one kept the stop-failure block in the per-symbol state file
 * (`entryBlockedUntilMs`). Move a still-active block into the shared store and drop the
 * legacy fields so there is a single source of truth.
 */
export function migrateLegacySymbolBlocks(
  symbols: readonly string[],
  states: SymbolStateRegistry,
  blocks: SymbolEntryBlocks,
  logger: Logger,
  nowMs = Date.now(),
): void {
  for (const symbol of symbols) {
    const store = states.forSymbol(symbol);
    const { entryBlockedUntilMs: until, entryBlockedReason: reason } = store.get();
    if (until === undefined && reason === undefined) continue;
    if (until !== undefined && until > nowMs) {
      blocks.blockSymbol({
        symbol,
        blockedAtMs: nowMs,
        blockedUntilMs: until,
        reason: reason ?? 'LEGACY_STATE_BLOCK',
      });
      logger.warn('symbol_entry_block_migrated', { symbol, blockedUntil: until, reason });
    }
    store.set({ entryBlockedUntilMs: undefined, entryBlockedReason: undefined });
  }
}
