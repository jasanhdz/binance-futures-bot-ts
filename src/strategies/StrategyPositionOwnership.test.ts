import { describe, expect, it } from 'vitest';
import { type BotState } from '../shared/types';
import { resolveStrategyOwnership } from './StrategyPositionOwnership';

function state(overrides: Partial<BotState>): BotState {
  return { mode: 'LONG_RIDE', ...overrides };
}

describe('resolveStrategyOwnership', () => {
  it.each(['MICRO-BURST-V1-ETHUSDT-1', 'MICRO-BURST-ETHUSDT-1'])(
    'normalizes persisted Micro provenance without rewriting %s or adopting manual ownership',
    (lastTradeId) => {
      const persisted = state({
        positionOwner: 'BOT',
        tradeOrigin: 'BOT',
        lastStrategy: 'MICRO_BURST_V1',
        lastTradeId,
      } as unknown as Partial<BotState>);
      const before = JSON.stringify(persisted);
      expect(resolveStrategyOwnership(persisted)).toEqual({
        status: 'OWNED',
        strategyId: 'MICRO_BURST',
      });
      expect(JSON.stringify(persisted)).toBe(before);
      expect(
        resolveStrategyOwnership({
          ...persisted,
          positionOwner: 'EXTERNAL',
          tradeOrigin: 'MANUAL_EXTERNAL',
        }),
      ).toEqual({ status: 'EXTERNAL' });
    },
  );
  it('resolves canonical BOT ownership from consistent micro provenance', () => {
    expect(
      resolveStrategyOwnership(
        state({
          positionOwner: 'BOT',
          tradeOrigin: 'BOT',
          lastStrategy: 'MICRO_BURST',
          lastTradeId: 'MICRO-BURST-BTCUSDT-1',
        }),
      ),
    ).toEqual({ status: 'OWNED', strategyId: 'MICRO_BURST' });
  });

  it('resolves Micro Burst ownership from its canonical trade id', () => {
    expect(
      resolveStrategyOwnership(
        state({
          positionOwner: 'BOT',
          tradeOrigin: 'BOT',
          lastTradeId: 'MICRO-BURST-ETHUSDT-1',
        }),
      ),
    ).toEqual({ status: 'OWNED', strategyId: 'MICRO_BURST' });
  });

  // Persisted-state compatibility: positions left by retired strategies are recognised
  // (never re-owned by micro) so the runtime can keep protecting them.
  it.each([
    [{ positionOwner: 'AEGIS', lastTradeId: 'AEGIS-TURBO-BTCUSDT-1' }, 'AEGIS_TURBO'],
    [{ positionOwner: 'AEGIS', lastTradeId: 'MOMENTUM-RIDE-BTCUSDT-1' }, 'MOMENTUM_RIDE'],
    [
      {
        positionOwner: 'BOT',
        tradeOrigin: 'BOT',
        lastStrategy: 'AEGIS_TURBO',
        lastTradeId: 'AEGIS-TURBO-BTCUSDT-1',
      },
      'AEGIS_TURBO',
    ],
  ] as const)('classifies legacy retired-strategy state %j', (overrides, legacyStrategy) => {
    expect(resolveStrategyOwnership(state(overrides as Partial<BotState>))).toEqual({
      status: 'LEGACY_RETIRED',
      legacyStrategy,
    });
  });

  it('classifies verified legacy bot state without a prefixed trade id as retired', () => {
    expect(
      resolveStrategyOwnership(
        state({
          positionOwner: 'AEGIS',
          tradeOrigin: 'BOT',
          ownershipStatus: 'VERIFIED',
          lastTradeId: 'trade-1',
        }),
      ),
    ).toEqual({ status: 'LEGACY_RETIRED', legacyStrategy: 'UNSPECIFIED' });
  });

  it('fails closed when strategy fields conflict', () => {
    expect(
      resolveStrategyOwnership(
        state({
          positionOwner: 'BOT',
          tradeOrigin: 'BOT',
          lastStrategy: 'AEGIS_TURBO',
          lastTradeId: 'MICRO-BURST-BTCUSDT-1',
        }),
      ),
    ).toEqual({
      status: 'AMBIGUOUS',
      strategyIds: ['AEGIS_TURBO', 'MICRO_BURST'],
    });
  });

  it('never adopts external/manual ownership as a strategy', () => {
    expect(
      resolveStrategyOwnership(
        state({
          positionOwner: 'EXTERNAL',
          tradeOrigin: 'MANUAL_EXTERNAL',
          lastStrategy: 'AEGIS_TURBO',
        }),
      ),
    ).toEqual({ status: 'EXTERNAL' });
  });

  it('requires recovery when canonical BOT ownership lacks strategy evidence', () => {
    expect(
      resolveStrategyOwnership(
        state({
          positionOwner: 'BOT',
          tradeOrigin: 'BOT',
        }),
      ),
    ).toEqual({ status: 'UNKNOWN' });
  });
});
