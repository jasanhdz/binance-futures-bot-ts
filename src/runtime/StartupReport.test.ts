import { describe, expect, it, vi } from 'vitest';
import type { BotState } from '../shared/types';
import type { StateStore } from '../persistence/StateStore';
import { SymbolStateRegistry } from '../persistence/SymbolStateRegistry';
import { testTradingSettings } from '../testing/testConfig';
import { reportStartup, type StartupReportDeps, type StartupStatus } from './StartupReport';
import { createPublicOnlyExchange } from '../exchange/PublicOnlyExchange';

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
      notifier: {
        sendMessage: vi.fn(async () => undefined),
        sendAlert: vi.fn(),
        send: vi.fn(async () => undefined),
      },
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

  describe('startup notice (alerts channel)', () => {
    const identity = { user: 'u', hostname: 'h', platform: 'linux', release: 'r' };
    // Keyless mainnet shadow with micro-burst off: public-only exchange, no open positions.
    const keylessDeps = (startupNotice?: boolean) => {
      const notifier = {
        sendMessage: vi.fn(async () => undefined),
        sendAlert: vi.fn(async () => undefined),
        send: vi.fn(async (_channel: string, _message: string) => undefined),
      };
      const exchange = createPublicOnlyExchange(
        {
          getMarkPrice: async () => 100,
          readActivePosition: async () => {
            throw new Error('signed endpoint must not be called');
          },
          listCloseOrdersForSide: async () => {
            throw new Error('signed endpoint must not be called');
          },
        },
        { paperEquityUsdt: 10_000 },
      );
      const idle = memoryStore();
      const states = new SymbolStateRegistry({ ...idle, forSymbol: () => memoryStore() });
      return {
        notifier,
        deps: {
          exchange,
          logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          notifier,
          settings: testTradingSettings({
            bot: { environment: 'mainnet', mode: 'shadow' },
            strategies: { micro_burst: { mode: 'off' } },
          }),
          states,
          history: { logAccountSnapshot: vi.fn(async () => undefined) },
          tradingMode: 'MICRO_LIVE',
          formatNotice: (status: StartupStatus) =>
            `notice host=${status.identity.hostname} positions=${status.positions.length}`,
          ...(startupNotice === undefined ? {} : { startupNotice }),
        } as unknown as StartupReportDeps,
      };
    };

    it('is sent to the alerts channel in a keyless shadow with micro off and no positions', async () => {
      const { deps, notifier } = keylessDeps();
      await reportStartup(deps, {
        identity,
        symbols: ['BTCUSDT', 'ETHUSDT'],
        walletBalance: null,
        account: { walletBalance: 10_000, availableBalance: 10_000, equityTotal: 10_000 },
      });
      await vi.waitFor(() => expect(notifier.send).toHaveBeenCalledTimes(1));
      // One notice, built by the composition's formatter from the runtime status.
      expect(notifier.send).toHaveBeenCalledWith('alerts', 'notice host=h positions=0');
      // Not on the trades route: `telegram.notifications.trades` cannot drop it.
      expect(notifier.sendMessage).not.toHaveBeenCalled();
    });

    it('respects telegram.notifications.startup=false', async () => {
      const { deps, notifier } = keylessDeps(false);
      await reportStartup(deps, {
        identity,
        symbols: ['BTCUSDT'],
        walletBalance: null,
        account: { walletBalance: 10_000 },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(notifier.send).not.toHaveBeenCalled();
    });
  });
});
