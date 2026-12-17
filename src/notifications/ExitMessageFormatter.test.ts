import { describe, expect, it } from 'vitest';
import { type Side } from '../shared/types';
import { describeExit, formatRoe, formatSignedUsd } from './ExitMessageFormatter';

const state = {
  lastEntryPrice: 100,
  lastLeverage: 10,
  lastActualLeverage: undefined,
  lastStopRoe: -0.15,
  lastTakeProfitRoe: 0.25,
  lastTrailStop: undefined,
};

function classify(reason: string, pnl?: number, exitPrice = 100) {
  return describeExit({
    reason,
    pnl,
    botState: state,
    side: 'LONG' as Side,
    exitPrice,
    computeBracketPrice: (_side, entryPrice, roe, leverage, type) =>
      type === 'STOP' ? entryPrice * (1 + roe / leverage) : entryPrice * (1 + roe / leverage),
  });
}

describe('ExitMessageFormatter', () => {
  it('formats shared numeric values with the existing operational conventions', () => {
    expect(formatRoe(0.125)).toBe('+12.50% ROE');
    expect(formatRoe(-0.1)).toBe('-10.00% ROE');
    expect(formatSignedUsd(2.5)).toBe('+$2.50');
    expect(formatSignedUsd(-2.5)).toBe('-$2.50');
  });

  it.each([
    ['TIME_LIMIT', 'TIME_LIMIT_EXIT'],
    ['BREAK_EVEN', 'BREAK_EVEN_EXIT'],
    ['TRAILING_CALLBACK', 'TRAILING_STOP_EXIT'],
    ['AI_GUARDIAN_CLOSE', 'AI_GUARDIAN_EXIT'],
    ['EMERGENCY_STOP', 'RISK_CONTROL_EXIT'],
  ])('preserves canonical classification for %s', (reason, canonicalExitType) => {
    expect(classify(reason, -1).canonicalExitType).toBe(canonicalExitType);
  });

  it('classifies a close near the trailing stop before bracket prices', () => {
    expect(
      describeExit({
        reason: 'UNKNOWN',
        pnl: 1,
        botState: { ...state, lastTrailStop: 101 },
        side: 'LONG',
        exitPrice: 101.2,
        computeBracketPrice: () => 102,
      }),
    ).toMatchObject({ canonicalExitType: 'TRAILING_STOP_EXIT', emoji: '🛡️' });
  });

  it('classifies TP, SL, unknown, profit and loss fallbacks', () => {
    expect(classify('UNKNOWN', 1, 102.5)).toMatchObject({
      canonicalExitType: 'TAKE_PROFIT',
      displayExitLabel: 'TAKE PROFIT (TP)',
    });
    expect(classify('UNKNOWN', -1, 98.5)).toMatchObject({
      canonicalExitType: 'STOP_LOSS',
      displayExitLabel: 'STOP LOSS (SL)',
    });
    expect(classify('UNKNOWN')).toMatchObject({ canonicalExitType: 'CLOSE_OUTCOME_UNKNOWN' });
    expect(classify('UNKNOWN', 1, 100)).toMatchObject({
      canonicalExitType: 'PROFIT_EXIT_UNCLASSIFIED',
    });
    expect(classify('UNKNOWN', -1, 100)).toMatchObject({
      canonicalExitType: 'LOSS_EXIT_UNCLASSIFIED',
    });
  });
});

describe('exit label by trigger type, not by PnL sign (testnet N4)', () => {
  const stopFill = (pnl: number, exitPrice: number) =>
    describeExit({
      reason: 'MICRO_FLAT_ACCOUNTING_PENDING',
      pnl,
      trigger: 'STOP',
      botState: state,
      side: 'SHORT',
      exitPrice,
      computeBracketPrice: (_side, entryPrice, roe, leverage) => entryPrice * (1 - roe / leverage),
    });

  it('a profitable stop fill (mark trigger, better last-price fill) is a stop, not a TP', () => {
    expect(stopFill(0.3, 99.7)).toMatchObject({
      canonicalExitType: 'STOP_LOSS',
      displayExitLabel: 'STOP LOSS (SL)',
      emoji: '🛑',
    });
    expect(stopFill(0.3, 99.7).reason).toContain('ganancia');
    expect(stopFill(-1, 101)).toMatchObject({ canonicalExitType: 'STOP_LOSS' });
  });

  it('an external close is labelled as such whatever its PnL', () => {
    expect(
      describeExit({
        reason: 'MICRO_EXTERNAL_CLOSE_VERIFIED',
        pnl: 2,
        trigger: 'EXTERNAL',
        botState: state,
        side: 'LONG',
        exitPrice: 102.5,
        computeBracketPrice: () => 102.5,
      }),
    ).toMatchObject({ canonicalExitType: 'EXTERNAL_CLOSE', displayExitLabel: 'EXTERNAL CLOSE' });
  });

  it('an unclassified close is never presented as a TP or an SL', () => {
    expect(classify('UNKNOWN', 1, 100).displayExitLabel).toBe('CLOSE (PROFIT)');
    expect(classify('UNKNOWN', -1, 100).displayExitLabel).toBe('CLOSE (LOSS)');
  });
});
