import { isMicroBurstStrategy, isMicroBurstTradeId } from './MicroBurstLegacy';
import { type BotState } from '../shared/types';
import { type StrategyId } from './StrategyIdentity';

/**
 * Persisted-state compatibility: positions opened by strategies retired from the
 * runtime (identified by their historical strategy ids / trade-id prefixes) are
 * still recognised so they can be protected like external positions. These
 * literals only read old state files; nothing writes them anymore.
 */
const RETIRED_STRATEGY_IDS = new Set(['AEGIS_TURBO', 'MOMENTUM_RIDE']);
const RETIRED_TRADE_ID_PREFIXES = ['AEGIS-TURBO-', 'MOMENTUM-RIDE-'];
const RETIRED_POSITION_OWNER = 'AEGIS';

export type StrategyOwnershipResolution =
  | { status: 'OWNED'; strategyId: StrategyId }
  | { status: 'LEGACY_RETIRED'; legacyStrategy: string }
  | { status: 'AMBIGUOUS'; strategyIds: string[] }
  | { status: 'EXTERNAL' }
  | { status: 'UNKNOWN' };

export function isRetiredStrategyTradeId(tradeId: unknown): boolean {
  return (
    typeof tradeId === 'string' &&
    RETIRED_TRADE_ID_PREFIXES.some((prefix) => tradeId.startsWith(prefix))
  );
}

export function isRetiredPositionOwner(owner: unknown): boolean {
  return owner === RETIRED_POSITION_OWNER;
}

export function resolveStrategyOwnership(state: BotState): StrategyOwnershipResolution {
  if (state.positionOwner === 'EXTERNAL' || state.tradeOrigin === 'MANUAL_EXTERNAL') {
    return { status: 'EXTERNAL' };
  }

  const evidence = new Set<string>();
  if (isMicroBurstStrategy(state.lastStrategy)) evidence.add('MICRO_BURST');
  else if (state.lastStrategy && RETIRED_STRATEGY_IDS.has(state.lastStrategy)) {
    evidence.add(state.lastStrategy);
  }
  if (isMicroBurstTradeId(state.lastTradeId)) evidence.add('MICRO_BURST');
  for (const prefix of RETIRED_TRADE_ID_PREFIXES) {
    if (state.lastTradeId?.startsWith(prefix)) evidence.add(prefix.slice(0, -1).replace('-', '_'));
  }

  const strategyIds = [...evidence];
  if (strategyIds.length > 1) return { status: 'AMBIGUOUS', strategyIds };
  if (strategyIds.length === 0) {
    if (
      isRetiredPositionOwner(state.positionOwner) &&
      state.tradeOrigin === 'BOT' &&
      state.ownershipStatus === 'VERIFIED'
    ) {
      return { status: 'LEGACY_RETIRED', legacyStrategy: 'UNSPECIFIED' };
    }
    return { status: 'UNKNOWN' };
  }

  const strategyId = strategyIds[0];
  if (strategyId === 'MICRO_BURST') {
    return state.positionOwner === 'BOT'
      ? { status: 'OWNED', strategyId: 'MICRO_BURST' }
      : { status: 'UNKNOWN' };
  }

  if (
    state.positionOwner === 'BOT' ||
    isRetiredPositionOwner(state.positionOwner) ||
    state.tradeOrigin === 'BOT'
  ) {
    return { status: 'LEGACY_RETIRED', legacyStrategy: strategyId };
  }

  return { status: 'UNKNOWN' };
}
