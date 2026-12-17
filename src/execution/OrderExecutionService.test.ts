import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TradingExchangePort } from '../exchange/Exchange';
import type { StrategyExecutionIntent } from '../strategies/StrategyExecution';
import { OrderExecutionService, type OrderExecutionConfig } from './OrderExecutionService';
import { microTestIntent, microTestSizing } from '../testing/microExecutionFixtures';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const filters = {
  tickSize: 0.01,
  stepSize: 0.001,
  pricePrecision: 2,
  qtyPrecision: 3,
  minNotional: 5,
};
const position = { sideMode: 'BOTH' as const, qtyAbs: 2, entryPrice: 100, leverage: 20 };

function exchangeMock() {
  return {
    setLeverage: vi.fn(async () => undefined),
    ensureMarginType: vi.fn(async () => undefined),
    getSymbolFilters: vi.fn(async () => filters),
    // First read: no position before the entry; afterwards the opened position.
    readActivePosition: vi
      .fn(async (): Promise<typeof position | null> => position)
      .mockResolvedValueOnce(null),
    marketOpen: vi.fn(async () => ({
      avgPrice: 100,
      orderId: 'order-1',
      executedQty: 2,
      status: 'FILLED',
    })),
    readMarketOpenByClientOrderId: vi.fn(async () => null),
    closeSideMarketSafe: vi.fn(async () => undefined),
    listCloseOrdersForSide: vi.fn(async () => []),
    cancelOrderById: vi.fn(async () => undefined),
    getServerTime: vi.fn(async () => 2_000),
  };
}

type Mocked = ReturnType<typeof exchangeMock>;

function entryCoordinator() {
  return {
    withLiveHandoff: <T>(work: () => Promise<T>) => work(),
    blockedReason: vi.fn((): string | undefined => undefined),
    execute: vi.fn(
      async (
        intent: StrategyExecutionIntent,
        quantity: number,
        clientOrderId: string,
        send: (request: any, beforeSend?: () => boolean) => Promise<any>,
        isCurrent: () => boolean = () => true,
      ): Promise<any> => {
        const identity = { operationId: 'entry-op', mutationId: clientOrderId };
        if (!isCurrent())
          return { ...identity, status: 'BLOCKED', reason: 'ENTRY_IDENTITY_NOT_CURRENT' };
        const order = await send({ intent, quantity, clientOrderId }, isCurrent);
        return { ...identity, status: 'CONFIRMED', order };
      },
    ),
  };
}

function stopCoordinator() {
  return {
    supervise: vi.fn(async (..._args: any[]) => true),
    blockedReason: vi.fn((): string | undefined => undefined),
    stopRejection: vi.fn(
      (_tradeId: string): { code: number; atMs: number } | undefined => undefined,
    ),
  };
}

function setup(overrides: Partial<OrderExecutionConfig> = {}) {
  const exchange = exchangeMock();
  const entry = entryCoordinator();
  const stop = stopCoordinator();
  let now = 1_000_000;
  const sleep = vi.fn(async (ms: number) => {
    now += ms;
  });
  const service = new OrderExecutionService(exchange as unknown as TradingExchangePort, logger, {
    sizeEntry: async (intent) => microTestSizing(intent, 2, { observedAtMs: () => now }),
    entryCoordinator: entry as unknown as OrderExecutionConfig['entryCoordinator'],
    stopCoordinator: stop as unknown as OrderExecutionConfig['stopCoordinator'],
    confirmationAttempts: 2,
    confirmationDelaysMs: [300, 500],
    marketOpenAmbiguityDelaysMs: [0, 0],
    unprotectedCheckIntervalMs: 500,
    maxUnprotectedMs: 3_000,
    sleep,
    now: () => now,
    ...overrides,
  });
  const advance = (ms: number) => {
    now += ms;
  };
  return { service, exchange, entry, stop, sleep, clock: () => now, advance };
}

const intent = (overrides: Parameters<typeof microTestIntent>[0] = {}) =>
  microTestIntent({ requestedAt: 1_000_000, ...overrides });

describe('OrderExecutionService (micro entry + durable stop)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('opens with a durable structural stop and uses the RESULT fill without a confirmation delay', async () => {
    const { service, exchange, stop, sleep } = setup();
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'OPENED',
      orderId: 'order-1',
      entryPrice: 100,
      quantity: 2,
      metadata: {
        fill: { orderStatus: 'FILLED', executedQty: 2, avgFillPrice: 100 },
        hasStop: true,
        hasTakeProfit: false,
        effectiveStopPrice: 99,
      },
    });
    expect(exchange.marketOpen).toHaveBeenCalledWith(
      'ETHUSDT',
      'LONG',
      2,
      expect.stringMatching(/^se_/),
      expect.any(Function),
    );
    expect(stop.supervise).toHaveBeenCalledTimes(1);
    expect(stop.supervise.mock.calls[0][0]).toMatchObject({
      triggerPrice: 99,
      closePosition: true,
      positionQuantity: 2,
      entryPrice: 100,
    });
    // FILLED RESULT: the position cross-check runs immediately (no 300 ms sleep).
    expect(sleep).not.toHaveBeenCalled();
    // One read before the entry (pre-existing position check) and one cross-check.
    expect(exchange.readActivePosition).toHaveBeenCalledTimes(2);
    // Structured events checked by the testnet session report.
    expect(logger.info).toHaveBeenCalledWith(
      'entry_filled',
      expect.objectContaining({
        symbol: 'ETHUSDT',
        orderId: 'order-1',
        status: 'FILLED',
        executedQty: 2,
        avgPrice: 100,
      }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      'initial_stop_confirmed',
      expect.objectContaining({ symbol: 'ETHUSDT', stopPrice: 99 }),
    );
  });

  it('refuses to absorb a position that existed before the entry', async () => {
    const { service, exchange } = setup();
    exchange.readActivePosition.mockReset().mockResolvedValue(position);
    const result = await service.execute(intent());
    expect(result).toMatchObject({ status: 'DENIED', reason: 'POSITION_ALREADY_OPEN' });
    expect(exchange.marketOpen).not.toHaveBeenCalled();
  });

  it('logs a fill/position mismatch and protects the exchange position quantity', async () => {
    const { service, exchange, stop } = setup();
    exchange.marketOpen.mockResolvedValueOnce({
      avgPrice: 100,
      orderId: 'order-1',
      executedQty: 1.5,
      status: 'FILLED',
    });
    const result = await service.execute(intent());
    expect(result).toMatchObject({ status: 'OPENED', quantity: 2 });
    expect(logger.warn).toHaveBeenCalledWith(
      'entry_fill_position_mismatch',
      expect.objectContaining({ executedQty: 1.5, positionQty: 2 }),
    );
    expect(stop.supervise.mock.calls[0][0]).toMatchObject({ positionQuantity: 2 });
  });

  it('treats an unfilled expired market order as not opened after a flat cross-check', async () => {
    const { service, exchange, stop } = setup();
    exchange.marketOpen.mockResolvedValueOnce({
      avgPrice: 100,
      orderId: 'order-1',
      executedQty: 0,
      status: 'EXPIRED',
    });
    exchange.readActivePosition.mockReset().mockResolvedValue(null);
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'EXCHANGE_REJECTED',
      metadata: { positionStillOpen: false, reasonDetail: 'MARKET_ORDER_EXPIRED_UNFILLED' },
    });
    expect(stop.supervise).not.toHaveBeenCalled();
  });

  it('keeps ownership when a reported fill is not yet visible as a position', async () => {
    const { service, exchange } = setup();
    exchange.readActivePosition.mockReset().mockResolvedValue(null);
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'POSITION_CONFIRMATION_FAILED',
      metadata: { positionStillOpen: true },
    });
    expect(exchange.closeSideMarketSafe).not.toHaveBeenCalled();
  });

  it('returns a definitive stop rejection immediately, without waiting for the watcher', async () => {
    const { service, stop, sleep } = setup();
    stop.supervise.mockResolvedValue(false);
    stop.stopRejection.mockReturnValue({ code: -2021, atMs: 1 });
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'BRACKETS_FAILED',
      metadata: {
        stopRejected: true,
        stopRejectCode: -2021,
        positionStillOpen: true,
        reasonDetail: 'INITIAL_STOP_REJECTED_-2021',
      },
    });
    expect(stop.supervise).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('confirms an ambiguous stop with the fast watcher (observation only)', async () => {
    const { service, stop, sleep } = setup();
    stop.supervise
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const result = await service.execute(intent());
    expect(result.status).toBe('OPENED');
    expect(stop.supervise).toHaveBeenCalledTimes(3);
    expect(stop.supervise.mock.calls[0][2]).toBe(true);
    expect(stop.supervise.mock.calls[1][2]).toBe(false);
    expect(stop.supervise.mock.calls[2][2]).toBe(false);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 500]);
  });

  it('gives up on an unconfirmed stop after max_unprotected_ms', async () => {
    const { service, stop, sleep } = setup();
    stop.supervise.mockResolvedValue(false);
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'BRACKETS_FAILED',
      metadata: { unprotectedTimeout: true, unprotectedMs: 3_000, positionStillOpen: true },
    });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 500, 500, 500, 500, 500]);
    expect(stop.supervise).toHaveBeenCalledTimes(7);
  });

  it('a watcher confirmation that arrives after max_unprotected_ms is too late: timeout', async () => {
    // Testnet third run: the last lookup started at ~2.5 s and answered at 3.57 s.
    const { service, stop, advance } = setup();
    let call = 0;
    stop.supervise.mockImplementation(async () => {
      call += 1;
      if (call < 6) return false;
      advance(1_070);
      return true;
    });
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'BRACKETS_FAILED',
      metadata: { unprotectedTimeout: true, unprotectedMs: 3_570, positionStillOpen: true },
    });
    expect(stop.supervise).toHaveBeenCalledTimes(6);
    expect(logger.error).toHaveBeenCalledWith(
      'initial_stop_confirmed_late',
      expect.objectContaining({ unprotectedMs: 3_570, maxUnprotectedMs: 3_000 }),
    );
    expect(logger.info).not.toHaveBeenCalledWith(
      'initial_stop_confirmed_by_watcher',
      expect.anything(),
    );
  });

  it('accepts a confirmation observed exactly at the deadline', async () => {
    const { service, stop } = setup();
    let call = 0;
    stop.supervise.mockImplementation(async () => (call += 1) === 7);
    const result = await service.execute(intent());
    expect(result.status).toBe('OPENED');
    expect(logger.info).toHaveBeenCalledWith(
      'initial_stop_confirmed_by_watcher',
      expect.objectContaining({ unprotectedMs: 3_000 }),
    );
  });

  it('measures the unprotected time from the fill, not from the stop send', async () => {
    const { service, exchange, stop, sleep, advance } = setup();
    // The position cross-check after the fill takes 400 ms.
    exchange.readActivePosition
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => {
        advance(400);
        return { ...position };
      })
      .mockResolvedValue({ ...position });
    stop.supervise.mockResolvedValue(false);
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'FAILED',
      metadata: { unprotectedTimeout: true, unprotectedMs: 3_000 },
    });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 500, 500, 500, 500, 100]);
  });

  it('an initial stop confirmed only after the deadline (slow send) is too late too', async () => {
    const { service, stop, sleep, advance } = setup();
    stop.supervise.mockImplementationOnce(async () => {
      advance(3_200);
      return true;
    });
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'BRACKETS_FAILED',
      metadata: { unprotectedTimeout: true, unprotectedMs: 3_200 },
    });
    expect(stop.supervise).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'initial_stop_confirmed_late',
      expect.objectContaining({ unprotectedMs: 3_200 }),
    );
  });

  it('rounds the structural stop away from the entry on the tick grid', async () => {
    for (const [side, raw, expected] of [
      ['LONG', 98.996, 99],
      ['SHORT', 101.004, 101],
    ] as const) {
      const { service, exchange, stop } = setup();
      exchange.readActivePosition
        .mockReset()
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ ...position });
      const result = await service.execute(intent({ side, stopPrice: raw }));
      expect(result.status).toBe('OPENED');
      expect(stop.supervise.mock.calls[0][0].triggerPrice).toBe(expected);
    }
  });

  it('emergency-closes when tick rounding puts the stop through the fill', async () => {
    const { service, exchange, stop } = setup();
    exchange.readActivePosition
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...position, entryPrice: 99 })
      .mockResolvedValueOnce({ ...position, entryPrice: 99 })
      .mockResolvedValue(null);
    const result = await service.execute(intent({ stopPrice: 98.999 }));
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'BRACKETS_FAILED',
      metadata: { reasonDetail: 'invalid_structural_stop_geometry', positionStillOpen: false },
    });
    expect(exchange.closeSideMarketSafe).toHaveBeenCalledTimes(1);
    expect(stop.supervise).not.toHaveBeenCalled();
  });

  it('reports a definite coded rejection as transport-attempted, without reconciliation', async () => {
    const { service, entry, exchange } = setup();
    entry.execute.mockResolvedValueOnce({
      operationId: 'op',
      mutationId: 'm',
      status: 'REJECTED',
      code: -2019,
      transportAttempted: true,
    });
    const result = await service.execute(intent());
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'EXCHANGE_REJECTED',
      metadata: { marketOpenTransportAttempted: true, positionStillOpen: false },
    });
    expect(exchange.readMarketOpenByClientOrderId).not.toHaveBeenCalled();
  });

  it('reconciles a lost response by clientOrderId and never resubmits', async () => {
    const { service, entry, exchange } = setup();
    entry.execute.mockRejectedValueOnce(
      Object.assign(new Error('socket hang up'), { transportAttempted: true }),
    );
    exchange.readMarketOpenByClientOrderId.mockResolvedValueOnce(null).mockResolvedValueOnce({
      avgPrice: 100,
      orderId: 'order-1',
    } as never);
    const result = await service.execute(intent());
    expect(result.status).toBe('OPENED');
    expect(entry.execute).toHaveBeenCalledTimes(1);
  });

  it('blocks the symbol after an unresolved ambiguous submission', async () => {
    const marks: string[] = [];
    const { service, entry } = setup({ markMarketOpenAmbiguous: (symbol) => marks.push(symbol) });
    entry.execute.mockRejectedValueOnce(new Error('timeout'));
    expect(await service.execute(intent())).toMatchObject({
      status: 'FAILED',
      reason: 'MARKET_OPEN_AMBIGUOUS',
      metadata: { reasonDetail: 'submission_and_exchange_reconciliation_unresolved' },
    });
    expect(marks).toEqual(['ETHUSDT']);
    expect(await service.execute(intent({ episode: 'b' }))).toMatchObject({
      reason: 'MARKET_OPEN_AMBIGUOUS',
      metadata: { reasonDetail: 'symbol_blocked_pending_market_open_reconciliation' },
    });
    expect(entry.execute).toHaveBeenCalledTimes(1);
  });

  it('reports a non-confirmed coordinator outcome as ambiguous', async () => {
    const { service, entry } = setup();
    entry.execute.mockResolvedValueOnce({
      operationId: 'op',
      mutationId: 'm',
      status: 'UNKNOWN',
      reason: 'ENTRY_SUBMISSION_UNKNOWN',
      transportAttempted: true,
    });
    expect(await service.execute(intent())).toMatchObject({
      status: 'FAILED',
      reason: 'MARKET_OPEN_AMBIGUOUS',
      metadata: { marketOpenTransportAttempted: true },
    });
  });

  it('denies when the final admission check fails before sending', async () => {
    const { service, exchange } = setup({ isEntryCurrent: () => false });
    expect(await service.execute(intent())).toMatchObject({
      status: 'DENIED',
      reason: 'SHARED_SAFETY_DENIED',
      metadata: { reasonDetail: 'ENTRY_IDENTITY_NOT_CURRENT' },
    });
    expect(exchange.marketOpen).not.toHaveBeenCalled();
  });

  it('denies invalid sizing evidence before any order', async () => {
    const { service, exchange } = setup({
      sizeEntry: async (i) => ({ ...microTestSizing(i, 2), contextualEvidence: undefined }),
    });
    expect(await service.execute(intent())).toMatchObject({
      status: 'DENIED',
      reason: 'INVALID_SIZE',
      metadata: { reasonDetail: 'MICRO_CONTEXTUAL_SIZING_SNAPSHOT_REQUIRED' },
    });
    const offStep = setup({ sizeEntry: async (i) => microTestSizing(i, 2.0005) });
    expect(await offStep.service.execute(intent())).toMatchObject({ reason: 'INVALID_SIZE' });
    expect(exchange.marketOpen).not.toHaveBeenCalled();
    expect(offStep.exchange.marketOpen).not.toHaveBeenCalled();
  });

  it('denies non-micro strategies, unverified policies and unsupported protection', async () => {
    const { service, exchange } = setup();
    const base = intent();
    const cases: Array<[StrategyExecutionIntent, string, string | undefined]> = [
      [
        { ...base, identity: { ...base.identity, strategyId: 'TEST_PROBE' as never } },
        'STRATEGY_NOT_LIVE',
        undefined,
      ],
      [
        { ...base, metadata: { ...base.metadata, contextualPolicy: { digest: 'forged' } } },
        'STRATEGY_IDENTITY_INVALID',
        'MICRO_CONTEXTUAL_POLICY_UNVERIFIED',
      ],
      [{ ...base, takeProfitRoe: 0.2 }, 'INVALID_SIZE', 'unsupported_roe_protection'],
      [{ ...base, structuralStopPrice: undefined }, 'INVALID_SIZE', 'missing_stop_specification'],
      [{ ...base, structuralStopPrice: NaN }, 'INVALID_SIZE', 'invalid_structural_stop_price'],
      [{ ...base, leverage: 0 }, 'INVALID_LEVERAGE', undefined],
    ];
    for (const [candidate, reason, detail] of cases) {
      const result = await service.execute(candidate);
      expect(result).toMatchObject({ status: 'DENIED', reason });
      if (detail) expect(result.metadata.reasonDetail).toBe(detail);
    }
    expect(exchange.setLeverage).not.toHaveBeenCalled();
  });

  it('denies while a durable journal is blocked', async () => {
    const { service, stop, exchange } = setup();
    stop.blockedReason.mockReturnValue('STOP_MUTATION_PENDING');
    expect(await service.execute(intent())).toMatchObject({
      status: 'DENIED',
      reason: 'SHARED_SAFETY_DENIED',
      metadata: { reasonDetail: 'STOP_MUTATION_PENDING' },
    });
    expect((exchange as Mocked).setLeverage).not.toHaveBeenCalled();
  });
});
