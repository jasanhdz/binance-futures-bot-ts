import { describe, expect, it } from 'vitest';
import { DEFAULT_COSTS } from './TrendEnsembleDefinition';
import { emptyPaperBook, executeAtOpen, settleBar } from './TrendPaperBook';
import { rebalanceDecision } from './TrendSizing';

const SYMBOLS = ['BTCUSDT', 'ETHUSDT'];

describe('TrendPaperBook', () => {
  it('fills targets at the open with taker fee + slippage (5 + 3 bps per side)', () => {
    const book = emptyPaperBook(SYMBOLS, 10_000);
    const result = executeAtOpen(
      book,
      SYMBOLS,
      { BTCUSDT: 100, ETHUSDT: Number.NaN },
      { BTCUSDT: 0.5, ETHUSDT: -0.5 },
      DEFAULT_COSTS,
      0.25,
    );
    expect(book.quantity.BTCUSDT).toBe(50);
    expect(book.quantity.ETHUSDT).toBe(0);
    expect(result.unpriced).toEqual(['ETHUSDT']);
    expect(result.fees).toBeCloseTo(5_000 * 0.0005, 12);
    expect(result.slippage).toBeCloseTo(5_000 * 0.0003, 12);
    expect(book.cash).toBeCloseTo(10_000 - 5_000 - 4, 9);
    expect(result.fills[0]).toMatchObject({
      action: 'ENTER',
      quantityBefore: 0,
      quantityAfter: 50,
    });
  });

  it('long pays a positive funding rate and short receives it, priced at the close', () => {
    const book = emptyPaperBook(SYMBOLS, 10_000);
    book.quantity.BTCUSDT = 10;
    book.quantity.ETHUSDT = -20;
    book.lastMark.BTCUSDT = 100;
    book.lastMark.ETHUSDT = 50;
    book.cash = 10_000 - 1_000 + 1_000;
    const rate = 0.0001;
    const settlement = settleBar(
      book,
      SYMBOLS,
      { BTCUSDT: 110, ETHUSDT: 40 },
      {
        BTCUSDT: [{ timeMs: 1, rate }],
        ETHUSDT: [{ timeMs: 1, rate }],
      },
      1,
    );
    const btcPaid = 10 * 110 * rate;
    const ethPaid = -20 * 40 * rate;
    expect(settlement.funding.map((f) => f.paid)).toEqual([btcPaid, ethPaid]);
    expect(btcPaid).toBeGreaterThan(0);
    expect(ethPaid).toBeLessThan(0);
    expect(settlement.fundingPaid).toBeCloseTo(btcPaid + ethPaid, 12);
    expect(settlement.equity).toBeCloseTo(10_000 - btcPaid - ethPaid + 10 * 110 - 20 * 40, 9);
    expect(book.lastMark).toEqual({ BTCUSDT: 110, ETHUSDT: 40 });
  });

  it('applies the no-trade band to same-sign resizes only', () => {
    expect(rebalanceDecision(1_000, 1_200, 0.25).trade).toBe(false);
    expect(rebalanceDecision(1_000, 1_300, 0.25)).toMatchObject({ trade: true, resize: true });
    expect(rebalanceDecision(1_000, -10, 0.25)).toMatchObject({ trade: true, flips: true });
    expect(rebalanceDecision(1_000, 0, 0.25)).toMatchObject({ trade: true, exits: true });
    expect(rebalanceDecision(0, 5, 0.25)).toMatchObject({ trade: true, enters: true });
    const book = emptyPaperBook(SYMBOLS, 10_000);
    book.quantity.BTCUSDT = 10;
    book.lastMark.BTCUSDT = 100;
    book.cash = 9_000;
    const result = executeAtOpen(
      book,
      SYMBOLS,
      { BTCUSDT: 100 },
      { BTCUSDT: 0.11 },
      DEFAULT_COSTS,
      0.25,
    );
    expect(result.fills).toEqual([]);
    expect(result.heldInBand).toEqual(['BTCUSDT']);
    expect(book.quantity.BTCUSDT).toBe(10);
  });
});
