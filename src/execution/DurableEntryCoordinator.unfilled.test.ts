import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryExecutionJournal } from './ExecutionJournal';
import { DurableEntryCoordinator, type DurableEntryRequest } from './DurableEntryCoordinator';
import { OrderExecutionService, type OrderExecutionConfig } from './OrderExecutionService';
import type { TradingExchangePort } from '../exchange/Exchange';
import { microTestIntent, microTestSizing } from '../testing/microExecutionFixtures';

const scope = { account: 'fixture-primary', environment: 'fixture' };
const expired = { avgPrice: 0, orderId: '777', executedQty: 0, status: 'EXPIRED' };
const coordinators: DurableEntryCoordinator[] = [];
afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) await coordinator.close().catch(() => {});
});

function harness(confirmNoPosition?: (request: DurableEntryRequest) => Promise<boolean>) {
  const journal = new InMemoryExecutionJournal();
  const lookup = vi.fn(async () => null);
  const coordinator = new DurableEntryCoordinator({
    scope,
    journal: () => journal,
    lookup,
    confirmHandoff: async () => true,
    ...(confirmNoPosition ? { confirmNoPosition } : {}),
  });
  coordinators.push(coordinator);
  return { coordinator, journal, lookup };
}

const events = async (journal: InMemoryExecutionJournal, operationId: string) =>
  (await journal.read(operationId)).map((entry) => entry.event);

describe('EXPIRED zero-fill market entry', () => {
  it('resolves deterministically as no position after one cross-check', async () => {
    const flat = vi.fn(async () => true);
    const h = harness(flat);
    await h.coordinator.start();
    const result = await h.coordinator.execute(microTestIntent(), 2, 'se_expired', async () => ({
      ...expired,
    }));
    expect(result).toMatchObject({
      status: 'NOT_FILLED',
      order: { orderId: '777', status: 'EXPIRED', executedQty: 0 },
    });
    expect(flat).toHaveBeenCalledTimes(1);
    expect(h.lookup).not.toHaveBeenCalled();
    expect(await events(h.journal, result.operationId)).toEqual([
      'PREPARED',
      'SUBMITTED',
      'CLOSE_PENDING',
      'CLOSED',
    ]);
    // The mutation is terminal: it no longer blocks entries.
    expect(h.coordinator.blockedReason()).toBeUndefined();
  });

  it.each([
    ['a position is visible', async () => false],
    ['the cross-check fails', async () => Promise.reject(new Error('timeout'))],
  ])('stays ambiguous when %s', async (_label, check) => {
    const h = harness(check);
    await h.coordinator.start();
    const result = await h.coordinator.execute(microTestIntent(), 2, 'se_expired', async () => ({
      ...expired,
    }));
    expect(result).toMatchObject({
      status: 'UNKNOWN',
      reason: 'ENTRY_UNFILLED_POSITION_UNCONFIRMED',
    });
    expect(h.coordinator.blockedReason()).toBe('ENTRY_MUTATION_PENDING');
  });

  it('stays ambiguous without a cross-check capability', async () => {
    const h = harness();
    await h.coordinator.start();
    const result = await h.coordinator.execute(microTestIntent(), 2, 'se_expired', async () => ({
      ...expired,
    }));
    expect(result.status).toBe('UNKNOWN');
  });

  it('does not treat a partially filled EXPIRED entry as unfilled', async () => {
    const flat = vi.fn(async () => true);
    const h = harness(flat);
    await h.coordinator.start();
    const result = await h.coordinator.execute(microTestIntent(), 2, 'se_partial', async () => ({
      avgPrice: 100,
      orderId: '778',
      executedQty: 1,
      status: 'EXPIRED',
    }));
    expect(result.status).toBe('CONFIRMED');
    expect(flat).not.toHaveBeenCalled();
  });

  it('OrderExecutionService clears the ambiguity marker and reports a non-entry', async () => {
    const h = harness(async () => true);
    await h.coordinator.start();
    const marketOpen = vi.fn(async () => ({ ...expired }));
    const exchange = {
      setLeverage: vi.fn(async () => undefined),
      ensureMarginType: vi.fn(async () => undefined),
      getSymbolFilters: vi.fn(async () => ({
        tickSize: 0.01,
        stepSize: 0.001,
        pricePrecision: 2,
        qtyPrecision: 3,
        minNotional: 5,
      })),
      readActivePosition: vi.fn(async () => null),
      marketOpen,
      readMarketOpenByClientOrderId: vi.fn(async () => null),
    };
    const stop = {
      supervise: vi.fn(async () => true),
      blockedReason: () => undefined,
      stopRejection: () => undefined,
    };
    const markMarketOpenAmbiguous = vi.fn();
    const clearMarketOpenAmbiguity = vi.fn();
    const service = new OrderExecutionService(
      exchange as unknown as TradingExchangePort,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      {
        sizeEntry: async (intent) => microTestSizing(intent, 2),
        entryCoordinator: h.coordinator,
        stopCoordinator: stop as unknown as OrderExecutionConfig['stopCoordinator'],
        confirmationAttempts: 1,
        confirmationDelaysMs: [],
        markMarketOpenAmbiguous,
        clearMarketOpenAmbiguity,
        sleep: async () => {},
      },
    );
    const result = await service.execute(microTestIntent());
    expect(result).toMatchObject({
      status: 'FAILED',
      reason: 'EXCHANGE_REJECTED',
      metadata: {
        reasonDetail: 'MARKET_ORDER_EXPIRED_UNFILLED',
        positionStillOpen: false,
        orderId: '777',
      },
    });
    expect(clearMarketOpenAmbiguity).toHaveBeenCalledWith('ETHUSDT');
    expect(markMarketOpenAmbiguous).not.toHaveBeenCalled();
    expect(stop.supervise).not.toHaveBeenCalled();
    expect(marketOpen).toHaveBeenCalledTimes(1);
    expect(h.coordinator.blockedReason()).toBeUndefined();
  });
});
