import {
  evaluateGuardianAction,
  type GuardianConfig,
  type GuardianContext,
} from './ProfitGuardian';
import { describe, it, expect } from 'vitest';

describe('ProfitGuardian safety logic verification', () => {
  describe('Safety Net (Trailing)', () => {
    const config: GuardianConfig = {
      beTriggerRoe: 0.1,
      beOffsetPct: 0.003,
      trailingDev: 0.015,
      trailingActivationRoe: 0.15,
      trailingCallbackRoe: 0.3,
    };

    const baseCtx: GuardianContext = {
      entryPrice: 1000,
      currentPrice: 1000,
      peakPrice: 1000,
      positionSide: 'SHORT',
      leverage: 20,
    };

    it('should NOT trigger below activation (14% ROE)', () => {
      // ROE = 14% -> Price = 1000 * (1 - 0.14/20) = 993
      const ctx = { ...baseCtx, currentPrice: 993, peakRoe: 0.14 };
      const action = evaluateGuardianAction(ctx, config);
      // Should be BE or HOLD, but definitely not TRAILING_SAFETY_NET
      expect(action.type).not.toBe('CLOSE_MARKET');
    });

    it('should trigger CLOSE when callback hit (Peak 20%, Current 13%)', () => {
      // Peak ROE = 20%
      // Trigger ROE = 20% * (1 - 0.30) = 14%
      // Current ROE = 13% (Price = 1000 * (1 - 0.13/20) = 993.5)

      const ctx = {
        ...baseCtx,
        currentPrice: 993.5,
        peakRoe: 0.2,
      };

      const action = evaluateGuardianAction(ctx, config);
      expect(action).toEqual({ type: 'CLOSE_MARKET', reason: 'TRAILING_SAFETY_NET' });
    });

    it('should MOVE SL when callback pending (Peak 20%, Current 18%)', () => {
      // Peak ROE = 20%
      // Trigger ROE = 14%
      // Trigger Price = 1000 * (1 - 0.14/20) = 993
      // Current Price = 991 (18% ROE) -> Safe

      const ctx = {
        ...baseCtx,
        currentPrice: 991,
        peakRoe: 0.2,
      };

      const action = evaluateGuardianAction(ctx, config);
      expect(action.type).toBe('MOVE_SL_TRAILING');
      if (action.type === 'MOVE_SL_TRAILING') {
        expect(action.price).toBeCloseTo(993, 1);
      }
    });
  });
});
