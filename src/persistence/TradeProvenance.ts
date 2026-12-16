import { isMicroBurstStrategy } from '../strategies/MicroBurstLegacy';
import type { StrategyIdentity } from '../strategies/StrategyIdentity';
import type { HistoryProvenance } from '../observability/StrategyHistoryService';
import type { HistoryStrategy } from './TradeHistoryLogger';
import type { SymbolStateRegistry } from './SymbolStateRegistry';

/** Which strategy (and code/config identity) a symbol's trade belongs to, for history rows. */
export class TradeProvenance {
  constructor(
    private readonly states: SymbolStateRegistry,
    private readonly microBurstIdentity: StrategyIdentity,
  ) {}

  identityFor(strategy: HistoryStrategy): HistoryProvenance {
    if (strategy === 'MICRO_BURST') return this.microBurstIdentity;
    // Retired strategies have no live identity; history keeps their persisted provenance.
    return { strategyVersion: 'LEGACY', codeCommitSha: '' };
  }

  strategyForSymbol(symbol: string, tradeId?: string): HistoryStrategy {
    const stateStrategy = this.states.forSymbol(symbol).get().lastStrategy;
    if (tradeId?.startsWith('MICRO-BURST-') || isMicroBurstStrategy(stateStrategy))
      return 'MICRO_BURST';
    return stateStrategy ?? 'MICRO_BURST';
  }
}
