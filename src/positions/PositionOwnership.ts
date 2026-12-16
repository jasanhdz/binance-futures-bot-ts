import type { BotState } from '../shared/types';
import {
  isRetiredPositionOwner,
  isRetiredStrategyTradeId,
} from '../strategies/StrategyPositionOwnership';

/** Bot-opened, ownership-verified and counted in bot metrics. */
export function isVerifiedBotOwnedState(state: BotState): boolean {
  return (
    (state.positionOwner === 'BOT' || isRetiredPositionOwner(state.positionOwner)) &&
    state.tradeOrigin === 'BOT' &&
    state.ownershipStatus === 'VERIFIED' &&
    state.eligibleForBotMetrics === true
  );
}

/** Bot-opened and verified, even if excluded from metrics (e.g. recovery pending). */
export function isVerifiedBotPosition(state: BotState): boolean {
  return (
    (state.positionOwner === 'BOT' || isRetiredPositionOwner(state.positionOwner)) &&
    state.tradeOrigin === 'BOT' &&
    state.ownershipStatus === 'VERIFIED'
  );
}

/** A position left open by a retired strategy. */
export function isLegacyBotOwnedState(state: BotState): boolean {
  return (
    !isVerifiedBotOwnedState(state) &&
    state.mode !== 'IDLE' &&
    isRetiredStrategyTradeId(state.lastTradeId)
  );
}
