import { describe, expect, it, vi } from 'vitest';
import { TelegramCommandHandlers } from './TelegramCommandHandlers';

function makeHandlers(overrides: Record<string, any> = {}) {
  const activePositions = overrides.activePositions ?? {};
  const closeOrdersBySymbolSide = overrides.closeOrdersBySymbolSide ?? {};
  const exchange = {
    getUSDTBalance: vi.fn().mockResolvedValue(500),
    getUSDTAccountSnapshot: vi.fn().mockResolvedValue(overrides.accountSnapshot ?? {}),
    readActivePosition: vi.fn(async (symbol: string, side: string) => {
      if (typeof overrides.readActivePosition === 'function') {
        return overrides.readActivePosition(symbol, side);
      }
      return activePositions[`${symbol}:${side}`] ?? activePositions[symbol]?.[side] ?? null;
    }),
    getMarkPrice: vi.fn(async (symbol: string) => overrides.markPrices?.[symbol] ?? 3000),
    listCloseOrdersForSide: vi.fn(
      async (symbol: string, side: string) =>
        closeOrdersBySymbolSide[`${symbol}:${side}`] ?? overrides.closeOrders ?? [],
    ),
    marketOpen: vi.fn(),
    placeStopClose: vi.fn(),
    placeTpClose: vi.fn(),
    cancelOrderById: vi.fn(),
    closeSideMarketSafe: vi.fn(),
  };
  const defaultState = { mode: 'IDLE' };
  const stateStores = new Map<string, any>();
  for (const [symbol, value] of Object.entries(overrides.statesBySymbol ?? {})) {
    stateStores.set(symbol, {
      get: vi.fn(() => value),
      set: vi.fn(),
      reset: vi.fn(),
    });
  }
  const state = {
    get: vi.fn(() => overrides.state ?? defaultState),
    set: vi.fn(),
    reset: vi.fn(),
    forSymbol: vi.fn(
      (symbol: string) =>
        stateStores.get(symbol) ?? {
          get: vi.fn(() => overrides.state ?? defaultState),
          set: vi.fn(),
          reset: vi.fn(),
        },
    ),
  };
  const configManager = {
    getProtectionConfig: vi.fn(() => ({
      leverage: 20,
      hardStopRoe: -0.4,
      tpRoe: 0.5,
      maxHoldMs: 8 * 60 * 60 * 1000,
      trailingActivationRoe: 0.15,
      trailingCallbackRoe: 0.08,
    })),
    getRiskConfig: vi.fn(() => ({
      maxTradesPerDay: 20,
      minCooldownMs: 15 * 60 * 1000,
      dailyLossStopPct: 0.05,
      maxLiquidityStress: 0.7,
      requireBrackets: true,
    })),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const handlers = new TelegramCommandHandlers({
    exchange: exchange as any,
    state: state as any,
    settings: configManager as any,
    logger,
    tradingMode: 'MICRO_LIVE',
    getRuntimeSnapshot: () => ({
      tradingMode: 'MICRO_LIVE',
      isRunning: true,
      tradesToday: 3,
      consecutiveLosses: 1,
      dailyPnlPct: undefined,
      dailyStartBalance: null,
      liquidityStressBySymbol: {},
      microBurst: { enabled: true, mode: 'LIVE' },
    }),
    getActiveSymbols: () => overrides.symbols ?? ['ETHUSDT'],
  });
  return { handlers, exchange, state, configManager, logger };
}

describe('TelegramCommandHandlers', () => {
  it('/help lists only the supported read-only commands', () => {
    const { handlers } = makeHandlers();
    const text = handlers.handleHelp();
    for (const command of [
      '/status',
      '/account',
      '/positions',
      '/trade',
      '/trades',
      '/config',
      '/risk',
      '/brackets',
    ]) {
      expect(text).toContain(command);
    }
    expect(text).not.toMatch(/signal|riskmode|blocks|momentum|probe|aegis/i);
  });

  it('/status shows runtime, micro mode and the symbol universe', async () => {
    const { handlers } = makeHandlers({ symbols: ['ETHUSDT', 'BTCUSDT'] });

    const text = await handlers.handleStatus();

    expect(text).toContain('Running: **Sí**');
    expect(text).toContain('Trading mode: **MICRO_LIVE**');
    expect(text).toContain('Micro-burst: **LIVE**');
    expect(text).toContain('ETHUSDT, BTCUSDT');
    expect(text).toContain('Posiciones abiertas: **0**');
  });

  it('/positions shows Ninguna when there are no active positions', async () => {
    const { handlers } = makeHandlers();

    await expect(handlers.handlePositions()).resolves.toContain('🟢 **Ninguna**');
  });

  it('/trade SYMBOL with active position shows peakRoe and lowestRoe', async () => {
    const { handlers, exchange } = makeHandlers({
      symbols: ['ETHUSDT'],
      activePositions: {
        ETHUSDT: {
          LONG: {
            sideMode: 'LONG',
            qtyAbs: 0.5,
            entryPrice: 100,
            leverage: 20,
            isolatedMargin: 2.5,
            unrealizedPnl: 0.75,
            roePct: 30,
          },
        },
      },
      markPrices: { ETHUSDT: 101.5 },
      statesBySymbol: {
        ETHUSDT: {
          mode: 'LONG_RIDE',
          lastSide: 'LONG',
          lastEntryAt: Date.now() - 90 * 60 * 1000,
          lastTradeId: 'MICRO-BURST-ETHUSDT-1',
          peakRoe: 0.145,
          lowestRoe: -0.038,
          breakEvenArmed: true,
          breakEvenExecuted: false,
          lastBreakEvenStop: 100.3,
          lastStopPrice: 99.5,
          lastTrailStop: 100.3,
          lastTrailingActivationRoe: 0.15,
        },
      },
      closeOrdersBySymbolSide: {
        'ETHUSDT:LONG': [
          { orderId: 'sl-1', type: 'STOP_MARKET', stopPrice: 99.5 },
          { orderId: 'tp-1', type: 'TAKE_PROFIT_MARKET', stopPrice: 103.1 },
        ],
      },
    });

    const text = await handlers.handleTrade('ETHUSDT');

    expect(text).toContain('Trade Status');
    expect(text).toContain('ETHUSDT **LONG**');
    expect(text).toContain('ROE actual: **+30.0%**');
    expect(text).toContain('Peak: **+14.5%**');
    expect(text).toContain('Worst: **-3.8%**');
    expect(text).toContain('MFE/MAE: **+14.5% / -3.8%**');
    expect(text).toContain('BE: **armado**');
    expect(text).not.toContain('Protect:');
    expect(text).toContain('SL: **$99.500**');
    expect(text).toContain('TP: **$103.10**');
    expect(text).toContain('Trade ID: **MICRO-BURST-ETHUSDT-1**');
    expect(exchange.marketOpen).not.toHaveBeenCalled();
    expect(exchange.placeStopClose).not.toHaveBeenCalled();
    expect(exchange.placeTpClose).not.toHaveBeenCalled();
    expect(exchange.cancelOrderById).not.toHaveBeenCalled();
  });

  it('/trade SYMBOL without active position responds without error', async () => {
    const { handlers } = makeHandlers();

    await expect(handlers.handleTrade('LINKUSDT')).resolves.toBe(
      'No hay posición activa para LINKUSDT',
    );
  });

  it('/trades lists multiple open positions with peaks and protection summary', async () => {
    const { handlers } = makeHandlers({
      symbols: ['ETHUSDT', 'LINKUSDT'],
      activePositions: {
        ETHUSDT: {
          LONG: {
            sideMode: 'LONG',
            qtyAbs: 0.5,
            entryPrice: 100,
            leverage: 20,
            isolatedMargin: 2.5,
            unrealizedPnl: 0.75,
            roePct: 30,
          },
        },
        LINKUSDT: {
          SHORT: {
            sideMode: 'SHORT',
            qtyAbs: 10,
            entryPrice: 20,
            leverage: 10,
            isolatedMargin: 20,
            unrealizedPnl: -1,
            roePct: -5,
          },
        },
      },
      markPrices: { ETHUSDT: 101.5, LINKUSDT: 20.1 },
      statesBySymbol: {
        ETHUSDT: {
          mode: 'LONG_RIDE',
          lastSide: 'LONG',
          peakRoe: 0.145,
          lowestRoe: -0.038,
          breakEvenArmed: true,
        },
        LINKUSDT: {
          mode: 'SHORT_RIDE',
          lastSide: 'SHORT',
          peakRoe: 0.02,
          lowestRoe: -0.05,
        },
      },
    });

    const text = await handlers.handleTrades();

    expect(text).toContain('ETHUSDT | LONG | ROE +30.0% | Peak +14.5% | Worst -3.8%');
    expect(text).toContain('LINKUSDT | SHORT | ROE -5.0% | Peak +2.0% | Worst -5.0%');
    expect(text).toContain('BE arm');
  });

  it('/config shows the neutral protection and risk configuration', async () => {
    const { handlers } = makeHandlers();

    const text = await handlers.handleConfig();

    expect(text).toContain('⚖️ Apalancamiento: **20x**');
    expect(text).toContain('Máx. operaciones/día: **20**');
    expect(text).toContain('Stop de pérdida diaria: **5.0%**');
    expect(text).toContain('Cooldown: **15.0 min**');
    expect(text).not.toMatch(/threshold|short gate|event risk/i);
  });

  it('/risk shows counters against the shared risk limits', async () => {
    const { handlers } = makeHandlers();

    const text = await handlers.handleRisk();

    expect(text).toContain('Trades hoy: **3 / 20**');
    expect(text).toContain('Pérdidas consecutivas: **1**');
    expect(text).toContain('Open positions: **0**');
    expect(text).toContain('Require brackets: **Sí**');
  });

  it('/account handles missing fields as N/D', async () => {
    const { handlers } = makeHandlers({ accountSnapshot: { walletBalance: 500 } });

    const text = await handlers.handleAccount();

    expect(text).toContain('👛 Wallet: **$500.00 USDT**');
    expect(text).toContain('🏦 Equity total: **N/D**');
    expect(text).toContain('💵 Disponible: **N/D**');
  });

  it('/brackets does not modify orders', async () => {
    const { handlers, exchange } = makeHandlers();

    await handlers.handleBrackets();

    expect(exchange.placeStopClose).not.toHaveBeenCalled();
    expect(exchange.placeTpClose).not.toHaveBeenCalled();
  });

  it('/trade does not break /positions', async () => {
    const { handlers } = makeHandlers();

    await handlers.handleTrade('ETHUSDT');

    await expect(handlers.handlePositions()).resolves.toContain('🟢 **Ninguna**');
  });
});
