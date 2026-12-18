import { describe, expect, it } from 'vitest';
import { type Exchange, isPortfolioTradingPort, isUnknownOrderError } from './Exchange';

describe('exchange capability ports', () => {
  it('keeps the runtime composite statically free of order mutations', () => {
    const exchange = {} as Exchange;
    expect(exchange).toBeDefined();
    // @ts-expect-error Exchange must not expose portfolio orders (PortfolioTradingPort only).
    const _submit = exchange.submitPortfolioOrderOnce;
    // @ts-expect-error Exchange must not expose account mutations.
    const _setLeverage = exchange.setLeverage;
  });

  it('recognises the portfolio trading port only when every method exists', () => {
    expect(isPortfolioTradingPort({})).toBe(false);
    expect(isPortfolioTradingPort(null)).toBe(false);
  });

  it('reads -2013 as unknown order in every error shape', () => {
    expect(isUnknownOrderError({ code: -2013 })).toBe(true);
    expect(isUnknownOrderError({ response: { data: { code: '-2013' } } })).toBe(true);
    expect(isUnknownOrderError({ code: -1021 })).toBe(false);
  });
});
