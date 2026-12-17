/**
 * Portfolio port of BinanceExchange (trend-ensemble live book) over the real in-house REST
 * client; only `fetch` is stubbed with Binance-format payloads. Pins the exact parameters
 * sent (reduce-only, IOC, step/tick formatting, client ids) and the lookup semantics
 * (-2013 → null, errors surface with their Binance code).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BinanceExchange } from './BinanceAdapter';
import { testBinanceConnection } from '../testing/testConfig';
import * as F from './binance/fixtures/restResponses';
import { resetRateLimitStateForTests } from './rate-limit';
import { classifyOrderError } from '../strategies/trend-ensemble/application/TrendOrderErrors';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

type Route = { status?: number; body: unknown };
type Sent = { method: string; path: string; params: URLSearchParams };

function stub(routes: Record<string, Route | unknown>) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const method = String(init.method ?? 'GET');
      sent.push({
        method,
        path: url.pathname,
        params: new URLSearchParams(method === 'POST' ? String(init.body ?? '') : url.search),
      });
      const route = routes[`${method} ${url.pathname}`];
      if (route === undefined)
        return new Response('{"code":-5000,"msg":"no route"}', { status: 404 });
      const explicit =
        route && typeof route === 'object' && 'body' in (route as object) ? (route as Route) : null;
      const body = explicit ? explicit.body : route;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status: explicit?.status ?? 200,
      });
    }),
  );
  return sent;
}

const ONE_WAY = { dualSidePosition: false };
const FILLED = {
  orderId: 1001,
  symbol: 'BTCUSDT',
  status: 'FILLED',
  clientOrderId: 'te-20261216-BTCUSDT-c001',
  price: '0',
  avgPrice: '50010.5',
  origQty: '0.034',
  executedQty: '0.034',
  cumQuote: '1700.357',
  timeInForce: 'GTC',
  type: 'MARKET',
  reduceOnly: true,
  closePosition: false,
  side: 'SELL',
  positionSide: 'BOTH',
  stopPrice: '0',
  workingType: 'CONTRACT_PRICE',
  updateTime: 1_766_000_000_000,
};

beforeEach(() => resetRateLimitStateForTests());
afterEach(() => {
  vi.unstubAllGlobals();
  resetRateLimitStateForTests();
});

describe('BinanceExchange portfolio port', () => {
  it('reads MARKET_LOT_SIZE, MIN_NOTIONAL and tick rules', async () => {
    stub({ 'GET /fapi/v1/exchangeInfo': F.EXCHANGE_INFO });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    expect(await exchange.readPortfolioSymbolRules('BTCUSDT')).toEqual({
      symbol: 'BTCUSDT',
      stepSize: '0.001',
      minQty: 0.001,
      maxQty: 120,
      limitStepSize: '0.001',
      limitMaxQty: 1000,
      minNotional: 100,
      tickSize: '0.10',
    });
  });

  it('sends a reduce-only MARKET order with the exact step and client id, RESULT response', async () => {
    const sent = stub({
      'GET /fapi/v1/exchangeInfo': F.EXCHANGE_INFO,
      'GET /fapi/v1/positionSide/dual': ONE_WAY,
      'POST /fapi/v1/order': FILLED,
    });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    const result = await exchange.submitPortfolioOrderOnce({
      symbol: 'BTCUSDT',
      side: 'SELL',
      quantity: 0.0340000001,
      reduceOnly: true,
      type: 'MARKET',
      clientOrderId: 'te-20261216-BTCUSDT-c001',
    });
    expect(result).toMatchObject({
      status: 'FILLED',
      executedQty: 0.034,
      avgPrice: 50010.5,
      reduceOnly: true,
      orderId: '1001',
    });
    const order = sent.find((s) => s.method === 'POST' && s.path === '/fapi/v1/order')!;
    expect(Object.fromEntries(order.params)).toMatchObject({
      symbol: 'BTCUSDT',
      side: 'SELL',
      type: 'MARKET',
      quantity: '0.034',
      reduceOnly: 'true',
      newClientOrderId: 'te-20261216-BTCUSDT-c001',
      newOrderRespType: 'RESULT',
    });
  });

  it('prices LIMIT IOC at the tick and never sends reduceOnly on openings', async () => {
    const sent = stub({
      'GET /fapi/v1/exchangeInfo': F.EXCHANGE_INFO,
      'GET /fapi/v1/positionSide/dual': ONE_WAY,
      'POST /fapi/v1/order': {
        ...FILLED,
        clientOrderId: 'te-20261216-BTCUSDT-o001',
        side: 'BUY',
        reduceOnly: false,
        status: 'EXPIRED',
        executedQty: '0',
        avgPrice: '0',
        type: 'LIMIT',
      },
    });
    const result = await new BinanceExchange(
      logger,
      testBinanceConnection(),
    ).submitPortfolioOrderOnce({
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantity: 0.034,
      reduceOnly: false,
      type: 'LIMIT_IOC',
      price: 50050.04,
      clientOrderId: 'te-20261216-BTCUSDT-o001',
    });
    expect(result).toMatchObject({ status: 'EXPIRED', executedQty: 0, avgPrice: 0 });
    const params = Object.fromEntries(sent.find((s) => s.method === 'POST')!.params);
    expect(params).toMatchObject({ type: 'LIMIT', timeInForce: 'IOC', price: '50050.0' });
    expect(params.reduceOnly).toBeUndefined();
  });

  it('refuses hedge mode before sending', async () => {
    const sent = stub({
      'GET /fapi/v1/exchangeInfo': F.EXCHANGE_INFO,
      'GET /fapi/v1/positionSide/dual': { dualSidePosition: true },
    });
    await expect(
      new BinanceExchange(logger, testBinanceConnection()).submitPortfolioOrderOnce({
        symbol: 'BTCUSDT',
        side: 'BUY',
        quantity: 0.01,
        reduceOnly: false,
        type: 'MARKET',
        clientOrderId: 'te-20261216-BTCUSDT-o001',
      }),
    ).rejects.toThrow(/ONE_WAY/);
    expect(sent.some((s) => s.method === 'POST')).toBe(false);
  });

  it('surfaces -2019 as a definitive margin rejection and 5xx as ambiguous', async () => {
    const routes = {
      'GET /fapi/v1/exchangeInfo': F.EXCHANGE_INFO,
      'GET /fapi/v1/positionSide/dual': ONE_WAY,
    };
    const request = {
      symbol: 'BTCUSDT',
      side: 'BUY' as const,
      quantity: 0.01,
      reduceOnly: false,
      type: 'MARKET' as const,
      clientOrderId: 'te-20261216-BTCUSDT-o001',
    };
    stub({ ...routes, 'POST /fapi/v1/order': F.ERRORS.marginInsufficient });
    const margin = await new BinanceExchange(logger, testBinanceConnection())
      .submitPortfolioOrderOnce(request)
      .catch((e: unknown) => e);
    expect(classifyOrderError(margin)).toBe('MARGIN_INSUFFICIENT');
    stub({ ...routes, 'POST /fapi/v1/order': F.ERRORS.gatewayHtml });
    const gateway = await new BinanceExchange(logger, testBinanceConnection())
      .submitPortfolioOrderOnce(request)
      .catch((e: unknown) => e);
    expect(classifyOrderError(gateway)).toBe('AMBIGUOUS');
  });

  it('looks orders up by clientOrderId; -2013 is null (unknown), not an error', async () => {
    stub({
      'GET /fapi/v1/order': { status: 400, body: '{"code":-2013,"msg":"Order does not exist."}' },
    });
    expect(
      await new BinanceExchange(logger, testBinanceConnection()).readPortfolioOrder(
        'BTCUSDT',
        'te-20261216-BTCUSDT-o001',
      ),
    ).toBeNull();
  });

  it('reads the account and one-way positions from REST', async () => {
    stub({
      'GET /fapi/v1/positionSide/dual': ONE_WAY,
      'GET /fapi/v2/account': {
        ...F.ACCOUNT_V2,
        totalWalletBalance: '10000',
        availableBalance: '7000',
        totalMarginBalance: '10100',
      },
      'GET /fapi/v2/positionRisk': [
        {
          symbol: 'BTCUSDT',
          positionAmt: '-0.040',
          entryPrice: '50000',
          markPrice: '49000',
          unRealizedProfit: '40',
          liquidationPrice: '74000',
          leverage: '2',
          marginType: 'isolated',
          isolatedMargin: '1000',
          positionSide: 'BOTH',
          updateTime: 1,
        },
        {
          symbol: 'ETHUSDT',
          positionAmt: '0',
          entryPrice: '0',
          markPrice: '2000',
          unRealizedProfit: '0',
          liquidationPrice: '0',
          leverage: '2',
          marginType: 'isolated',
          isolatedMargin: '0',
          positionSide: 'BOTH',
          updateTime: 1,
        },
      ],
    });
    const account = await new BinanceExchange(logger, testBinanceConnection()).readPortfolioAccount(
      ['BTCUSDT', 'ETHUSDT'],
    );
    expect(account).toMatchObject({
      positionMode: 'ONE_WAY',
      walletBalance: 10_000,
      availableBalance: 7_000,
      equity: 10_100,
      positions: [
        { symbol: 'BTCUSDT', quantity: -0.04, liquidationPrice: 74_000, marginType: 'isolated' },
        { symbol: 'ETHUSDT', quantity: 0, liquidationPrice: null },
      ],
    });
  });

  it('places a reduce-only STOP_MARKET algo order on the mark price and lists te-sl- stops', async () => {
    const sent = stub({
      'GET /fapi/v1/exchangeInfo': F.EXCHANGE_INFO,
      'POST /fapi/v1/algoOrder': {
        algoId: 77,
        clientAlgoId: 'te-sl-20261216-BTCUSDT-001',
        symbol: 'BTCUSDT',
        side: 'SELL',
        quantity: '0.1',
        triggerPrice: '44000.0',
        algoStatus: 'NEW',
      },
      'GET /fapi/v1/openAlgoOrders': [
        {
          algoId: 77,
          clientAlgoId: 'te-sl-20261216-BTCUSDT-001',
          symbol: 'BTCUSDT',
          side: 'SELL',
          quantity: '0.1',
          triggerPrice: '44000.0',
          algoStatus: 'NEW',
        },
        { algoId: 78, clientAlgoId: 'bot_sl_other', symbol: 'BTCUSDT', algoStatus: 'NEW' },
      ],
    });
    const exchange = new BinanceExchange(logger, testBinanceConnection());
    const placed = await exchange.placePortfolioStopOnce({
      symbol: 'BTCUSDT',
      side: 'SELL',
      quantity: 0.1,
      triggerPrice: 44_000.04,
      clientOrderId: 'te-sl-20261216-BTCUSDT-001',
    });
    expect(placed).toMatchObject({ algoId: '77', status: 'NEW', triggerPrice: 44_000 });
    const params = Object.fromEntries(sent.find((s) => s.method === 'POST')!.params);
    expect(params).toMatchObject({
      algoType: 'CONDITIONAL',
      type: 'STOP_MARKET',
      side: 'SELL',
      positionSide: 'BOTH',
      workingType: 'MARK_PRICE',
      reduceOnly: 'true',
      quantity: '0.100',
      triggerPrice: '44000.0',
      clientAlgoId: 'te-sl-20261216-BTCUSDT-001',
    });
    const stops = await exchange.listPortfolioStops('BTCUSDT', 'te-sl-');
    expect(stops.map((s) => s.clientOrderId)).toEqual(['te-sl-20261216-BTCUSDT-001']);
  });
});
