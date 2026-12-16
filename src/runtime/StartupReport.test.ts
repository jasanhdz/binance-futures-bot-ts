import { describe, expect, it, vi } from 'vitest';
import type { BotState } from '../shared/types';
import type { StateStore } from '../persistence/StateStore';
import { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import { testTradingSettings } from '../testing/testConfig';
import { reportStartup, type StartupReportDeps } from './StartupReport';

function memoryStore(initial: Partial<BotState> = {}): StateStore {
  const stores = new Map<string, StateStore>();
  let state = { mode: 'IDLE', ...initial } as BotState;
  const store: StateStore = {
    get: () => state,
    set: (patch) => (state = { ...state, ...patch }),
    reset: () => (state = { mode: 'IDLE' } as BotState),
    forSymbol: (symbol) => {
      if (!stores.has(symbol))
        stores.set(
          symbol,
          memoryStore(
            symbol === 'BTCUSDT'
              ? { mode: 'LONG_RIDE', lastSide: 'LONG', lastStrategy: 'MICRO_BURST' }
              : {},
          ),
        );
      return stores.get(symbol)!;
    },
  };
  return store;
}

describe('startup report', () => {
  it('logs the open positions recovered at startup (restart validation)', async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deps = {
      exchange: {
        getMarkPrice: vi.fn(async () => 100),
        readActivePosition: vi.fn(async () => ({
          sideMode: 'BOTH',
          qtyAbs: 0.01,
          entryPrice: 100,
          leverage: 3,
        })),
        listCloseOrdersForSide: vi.fn(async () => [
          { orderId: '1', type: 'STOP_MARKET', stopPrice: 99, owner: 'BOT' },
        ]),
      },
      logger,
      notifier: { sendMessage: vi.fn(async () => undefined), sendAlert: vi.fn() },
      settings: testTradingSettings(),
      states: new SymbolStateRegistry(memoryStore()),
      history: { logAccountSnapshot: vi.fn(async () => undefined) },
      tradingMode: 'MICRO_LIVE',
    } as unknown as StartupReportDeps;
    await reportStartup(deps, {
      identity: { user: 'u', hostname: 'h', platform: 'linux', release: 'r' },
      symbols: ['BTCUSDT', 'ETHUSDT'],
      walletBalance: 1000,
      account: { walletBalance: 1000 },
    });
    expect(logger.info).toHaveBeenCalledWith('startup_open_positions', {
      count: 1,
      positions: [
        { symbol: 'BTCUSDT', side: 'LONG', strategy: 'MICRO_BURST', size: 0.01, stopPrice: 99 },
      ],
    });
  });
});
