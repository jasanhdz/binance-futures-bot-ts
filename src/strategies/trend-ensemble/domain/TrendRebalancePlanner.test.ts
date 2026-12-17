import { describe, expect, it } from 'vitest';
import {
  capWeights,
  planRebalance,
  sliceQuantity,
  type PlannerSymbolRules,
  type RebalancePlanInput,
} from './TrendRebalancePlanner';

const BTC: PlannerSymbolRules = { stepSize: '0.001', minQty: 0.001, maxQty: 120, minNotional: 100 };
const DOGE: PlannerSymbolRules = { stepSize: '1', minQty: 1, maxQty: 50_000, minNotional: 5 };

function plan(
  symbols: { symbol?: string; w: number; q: number; p: number; rules?: PlannerSymbolRules }[],
  overrides: Partial<RebalancePlanInput> = {},
) {
  return planRebalance({
    capitalUsdt: 10_000,
    rebalanceBand: 0.25,
    maxGrossLeverage: 2,
    maxSymbolWeight: 1,
    maxOrderNotionalUsdt: 5_000,
    symbols: symbols.map((s, i) => ({
      symbol: s.symbol ?? `S${i}USDT`,
      targetWeight: s.w,
      currentQuantity: s.q,
      price: s.p,
      rules: s.rules ?? BTC,
    })),
    ...overrides,
  });
}

describe('planRebalance — one symbol', () => {
  const cases: {
    name: string;
    w: number;
    q: number;
    p: number;
    rules?: PlannerSymbolRules;
    action: string;
    skipped: string | null;
    legs: { kind: string; side: string; reduceOnly: boolean; quantity: number }[];
    planned: number;
  }[] = [
    {
      name: 'flat and flat target: nothing',
      w: 0,
      q: 0,
      p: 50_000,
      action: 'HOLD',
      skipped: 'FLAT',
      legs: [],
      planned: 0,
    },
    {
      name: 'enter long rounds down to the step',
      w: 0.3,
      q: 0,
      p: 50_000,
      action: 'ENTER',
      skipped: null,
      legs: [{ kind: 'OPEN', side: 'BUY', reduceOnly: false, quantity: 0.06 }],
      planned: 0.06,
    },
    {
      name: 'enter short',
      w: -0.25,
      q: 0,
      p: 2_000,
      rules: { ...BTC, stepSize: '0.01', minQty: 0.01, minNotional: 20 },
      action: 'ENTER',
      skipped: null,
      legs: [{ kind: 'OPEN', side: 'SELL', reduceOnly: false, quantity: 1.25 }],
      planned: -1.25,
    },
    {
      name: 'inside the band: hold',
      w: 0.3,
      q: 0.05,
      p: 50_000, // current 2500 vs target 3000: |500| <= 0.25 × 2500
      action: 'HOLD',
      skipped: 'IN_BAND',
      legs: [],
      planned: 0.05,
    },
    {
      name: 'outside the band upwards: increase',
      w: 0.4,
      q: 0.05,
      p: 50_000, // 4000 vs 2500
      action: 'RESIZE',
      skipped: null,
      legs: [{ kind: 'INCREASE', side: 'BUY', reduceOnly: false, quantity: 0.03 }],
      planned: 0.08,
    },
    {
      name: 'outside the band downwards: reduce-only',
      w: 0.1,
      q: 0.05,
      p: 50_000,
      action: 'RESIZE',
      skipped: null,
      legs: [{ kind: 'REDUCE', side: 'SELL', reduceOnly: true, quantity: 0.03 }],
      planned: 0.02,
    },
    {
      name: 'short reduced: reduce-only BUY',
      w: -0.1,
      q: -0.05,
      p: 50_000,
      action: 'RESIZE',
      skipped: null,
      legs: [{ kind: 'REDUCE', side: 'BUY', reduceOnly: true, quantity: 0.03 }],
      planned: -0.02,
    },
    {
      name: 'exit closes the exact position reduce-only',
      w: 0,
      q: 0.057,
      p: 50_000,
      action: 'EXIT',
      skipped: null,
      legs: [{ kind: 'CLOSE', side: 'SELL', reduceOnly: true, quantity: 0.057 }],
      planned: 0,
    },
    {
      name: 'flip is a reduce-only close plus an open',
      w: -0.2,
      q: 0.05,
      p: 50_000,
      action: 'FLIP',
      skipped: null,
      legs: [
        { kind: 'CLOSE', side: 'SELL', reduceOnly: true, quantity: 0.05 },
        { kind: 'OPEN', side: 'SELL', reduceOnly: false, quantity: 0.04 },
      ],
      planned: -0.04,
    },
    {
      name: 'entry below min notional is skipped (-4164 avoided)',
      w: 0.005,
      q: 0,
      p: 50_000, // 50 USDT < 100
      action: 'HOLD',
      skipped: 'BELOW_MIN_NOTIONAL',
      legs: [],
      planned: 0,
    },
    {
      name: 'target rounding to zero quantity is an exit',
      w: 0.000001,
      q: 0.01,
      p: 50_000,
      action: 'EXIT',
      skipped: null,
      legs: [{ kind: 'CLOSE', side: 'SELL', reduceOnly: true, quantity: 0.01 }],
      planned: 0,
    },
    {
      name: 'flip whose open is below min notional keeps only the close',
      w: -0.008,
      q: 0.05,
      p: 50_000,
      action: 'FLIP',
      skipped: 'BELOW_MIN_NOTIONAL',
      legs: [{ kind: 'CLOSE', side: 'SELL', reduceOnly: true, quantity: 0.05 }],
      planned: 0,
    },
    {
      name: 'increase above min notional is sent',
      w: 0.03,
      q: 0.003,
      p: 50_000, // 150 → 300 USDT: increase of 0.003 (150 USDT >= 100)
      action: 'RESIZE',
      skipped: null,
      legs: [{ kind: 'INCREASE', side: 'BUY', reduceOnly: false, quantity: 0.003 }],
      planned: 0.006,
    },
    {
      name: 'reduction of 50 USDT (< min notional) is allowed because it is reduce-only',
      w: 0.01,
      q: 0.003,
      p: 50_000, // 150 → 100: delta 0.001 = 50 USDT
      action: 'RESIZE',
      skipped: null,
      legs: [{ kind: 'REDUCE', side: 'SELL', reduceOnly: true, quantity: 0.001 }],
      planned: 0.002,
    },
    {
      name: 'no price: skipped',
      w: 0.3,
      q: 0,
      p: Number.NaN,
      action: 'HOLD',
      skipped: 'NO_PRICE',
      legs: [],
      planned: 0,
    },
    {
      name: 'integer step symbol',
      w: 0.1,
      q: 0,
      p: 0.37,
      rules: DOGE,
      action: 'ENTER',
      skipped: null,
      legs: [{ kind: 'OPEN', side: 'BUY', reduceOnly: false, quantity: 2702 }],
      planned: 2702,
    },
  ];

  it.each(cases)('$name', (c) => {
    const result = plan([{ w: c.w, q: c.q, p: c.p, rules: c.rules }]);
    const [symbol] = result.symbols;
    expect(symbol.action).toBe(c.action);
    expect(symbol.skipped).toBe(c.skipped);
    expect(
      symbol.legs.map((l) => ({
        kind: l.kind,
        side: l.side,
        reduceOnly: l.reduceOnly,
        quantity: l.quantity,
      })),
    ).toEqual(c.legs);
    expect(symbol.plannedQuantity).toBeCloseTo(c.planned, 9);
  });

  it('blocks increases (daily loss stop) but keeps closes and reductions', () => {
    const result = plan(
      [
        { w: 0.3, q: 0, p: 50_000 },
        { w: 0.1, q: 0.05, p: 50_000 },
        { w: -0.2, q: 0.05, p: 50_000 },
      ],
      { allowIncreases: false },
    );
    expect(result.symbols.map((s) => [s.action, s.skipped])).toEqual([
      ['HOLD', 'INCREASES_BLOCKED'],
      ['RESIZE', null],
      ['FLIP', 'INCREASES_BLOCKED'],
    ]);
    expect(result.symbols[2].legs.map((l) => l.kind)).toEqual(['CLOSE']);
  });
});

describe('slicing', () => {
  it('splits by max notional into near-equal slices on the step', () => {
    // 12000 USDT of BTC at 50000 = 0.24 BTC; 5000 max → 3 slices of 0.08
    const slices = sliceQuantity(0.24, 50_000, BTC, 5_000, false);
    expect(slices).toEqual([0.08, 0.08, 0.08]);
  });

  it('distributes the remainder one step at a time and keeps the total', () => {
    const slices = sliceQuantity(0.241, 50_000, BTC, 5_000, false);
    expect(slices).toEqual([0.081, 0.08, 0.08]);
    expect(slices.reduce((a, b) => a + b, 0)).toBeCloseTo(0.241, 9);
  });

  it('respects maxQty per order', () => {
    const slices = sliceQuantity(250, 1, { ...DOGE, maxQty: 100 }, 1e9, true);
    expect(slices).toEqual([84, 83, 83]);
  });

  it('never makes an opening slice below min notional (fewer, larger slices)', () => {
    // max order 50 USDT but min notional 100: one slice of 150 instead of 3 × 50
    const slices = sliceQuantity(0.003, 50_000, BTC, 50, false);
    expect(slices).toEqual([0.003]);
  });

  it('reduce-only legs may slice below min notional', () => {
    expect(sliceQuantity(0.003, 50_000, BTC, 50, true)).toEqual([0.001, 0.001, 0.001]);
  });

  it('plans the slices inside each leg and counts orders', () => {
    const result = plan([{ w: 1.2, q: 0, p: 50_000 }], { maxOrderNotionalUsdt: 5_000 });
    // weight clipped to 1 → 10000 USDT → 0.2 BTC → 2 slices of 0.1
    expect(result.clippedSymbols).toEqual(['S0USDT']);
    expect(result.symbols[0].legs[0].slices).toEqual([0.1, 0.1]);
    expect(result.orderCount).toBe(2);
  });
});

describe('caps', () => {
  it('clips per symbol, then scales the book to the gross cap', () => {
    const capped = capWeights({ A: 1.5, B: -0.9, C: 0.6 }, 1, 2);
    expect(capped.clipped).toEqual(['A']);
    expect(capped.grossScale).toBeCloseTo(2 / 2.5, 12);
    expect(capped.weights.A).toBeCloseTo(0.8, 12);
    expect(capped.weights.B).toBeCloseTo(-0.72, 12);
    expect(capped.gross).toBe(2);
  });

  it('reports the planned gross exposure of the book', () => {
    const result = plan([
      { w: 0.5, q: 0, p: 50_000 },
      { w: -0.5, q: 0, p: 50_000 },
    ]);
    expect(result.targetGross).toBeCloseTo(1, 12);
    expect(result.plannedGross).toBeCloseTo(1, 6);
    expect(result.grossScale).toBe(1);
  });
});
