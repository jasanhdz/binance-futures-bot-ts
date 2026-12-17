import { describe, expect, it } from 'vitest';
import { AccountState, parseUserDataEvent, type AccountStateEvent } from './AccountState';
import {
  ACCOUNT_CONFIG_UPDATE_LEVERAGE,
  ACCOUNT_UPDATE_CLOSED,
  ACCOUNT_UPDATE_OPEN,
  ALGO_UPDATE_STOP_FINISHED,
  ALGO_UPDATE_STOP_NEW,
  ALGO_UPDATE_STOP_TRIGGERED,
  LISTEN_KEY_EXPIRED,
  ORDER_TRADE_UPDATE_NEW,
  ORDER_TRADE_UPDATE_STOP_FILLED,
  TESTNET_ALGO_UPDATE_EXPIRED,
  TESTNET_ALGO_UPDATE_FINISHED,
  TESTNET_ALGO_UPDATE_NEW,
  TESTNET_ALGO_UPDATE_TRIGGERED,
  TESTNET_ALGO_UPDATE_TRIGGERING,
  TESTNET_ORDER_TRADE_UPDATE_STOP_MARKET_FILLED,
} from './fixtures/userDataEvents';

function seeded(now: { value: number }) {
  const state = new AccountState(() => now.value);
  state.seed({
    observedAtMs: now.value,
    canTrade: true,
    multiAssetsMargin: false,
    usdt: { walletBalance: 1_000, availableBalance: 1_000 },
    positions: [
      {
        symbol: 'ETHUSDT',
        positionSide: 'BOTH',
        positionAmt: 0,
        entryPrice: 0,
        unrealizedPnl: 0,
        marginType: 'isolated',
        isolatedWallet: 0,
      },
    ],
    leverage: { ETHUSDT: 5 },
  });
  state.setStreamHealthy(true);
  return state;
}

describe('parseUserDataEvent', () => {
  it('parses the documented event types from strings, objects and combined envelopes', () => {
    expect(parseUserDataEvent(JSON.stringify(ACCOUNT_UPDATE_OPEN))?.type).toBe('ACCOUNT_UPDATE');
    expect(parseUserDataEvent(ORDER_TRADE_UPDATE_STOP_FILLED)?.type).toBe('ORDER_TRADE_UPDATE');
    expect(parseUserDataEvent({ stream: 'key', data: ACCOUNT_CONFIG_UPDATE_LEVERAGE })?.type).toBe(
      'ACCOUNT_CONFIG_UPDATE',
    );
    expect(parseUserDataEvent(LISTEN_KEY_EXPIRED)?.type).toBe('LISTEN_KEY_EXPIRED');
    expect(parseUserDataEvent({ e: 'MARGIN_CALL', E: 1 })).toEqual({
      type: 'OTHER',
      eventType: 'MARGIN_CALL',
    });
    expect(parseUserDataEvent('not json')).toBeNull();
    expect(parseUserDataEvent({ e: 'ACCOUNT_UPDATE' })).toBeNull();
  });
});

describe('AccountState', () => {
  it('serves balances and positions from stream events', () => {
    const now = { value: 1_700_000_000_000 };
    const state = seeded(now);
    expect(state.position('ETHUSDT', 'LONG')).toBeNull();
    state.apply(parseUserDataEvent(ACCOUNT_CONFIG_UPDATE_LEVERAGE)!);
    state.apply(parseUserDataEvent(ORDER_TRADE_UPDATE_NEW)!);
    state.apply(parseUserDataEvent(ACCOUNT_UPDATE_OPEN)!);
    expect(state.position('ETHUSDT', 'LONG')).toEqual({
      sideMode: 'BOTH',
      qtyAbs: 0.05,
      entryPrice: 2000,
      leverage: 4,
      isolatedMargin: 20,
      unrealizedPnl: 0,
    });
    expect(state.position('ETHUSDT', 'SHORT')).toBeNull();
    expect(state.hasPosition('ETHUSDT')).toBe(true);
    expect(state.usdt()).toEqual({
      walletBalance: 1_000,
      availableBalance: 979.95,
      unrealizedPnlTotal: 0,
      equityTotal: 1_000,
    });
    expect(state.recentOrderUpdates('ETHUSDT')).toHaveLength(1);
    expect(state.accountView('ETHUSDT')).toMatchObject({
      canTrade: true,
      multiAssetsMargin: false,
      positions: [{ symbol: 'ETHUSDT', positionAmt: '0.05', isolated: true, leverage: '4' }],
      assets: [{ asset: 'USDT', walletBalance: '1000', availableBalance: '979.95' }],
    });
  });

  it('signals a protective fill and the position close for immediate supervision', () => {
    const now = { value: 1_700_000_000_000 };
    const state = seeded(now);
    const events: AccountStateEvent[] = [];
    state.onEvent((event) => events.push(event));
    state.apply(parseUserDataEvent(ACCOUNT_UPDATE_OPEN)!);
    state.apply(parseUserDataEvent(ORDER_TRADE_UPDATE_STOP_FILLED)!);
    // Between the fill and its ACCOUNT_UPDATE the stream cannot answer for the symbol.
    expect(state.position('ETHUSDT', 'LONG')).toBeUndefined();
    state.apply(parseUserDataEvent(ACCOUNT_UPDATE_CLOSED)!);
    expect(events.map((event) => event.kind)).toEqual([
      'POSITION_CHANGED',
      'PROTECTIVE_FILL',
      'POSITION_CLOSED',
    ]);
    expect(events[1]).toMatchObject({
      symbol: 'ETHUSDT',
      order: {
        clientOrderId: 'bot_sl_0123456789abcdef0123456789ab',
        status: 'FILLED',
        realizedProfit: -5.1,
      },
    });
    expect(state.position('ETHUSDT', 'LONG')).toBeNull();
    expect(state.usdt()?.walletBalance).toBe(994.9);
  });

  it('wakes supervision once when an algo stop triggers (ALGO_UPDATE, testnet 2026-12 F11)', () => {
    const now = { value: 1_700_000_000_000 };
    const state = seeded(now);
    const events: AccountStateEvent[] = [];
    state.onEvent((event) => events.push(event));
    state.apply(parseUserDataEvent(ACCOUNT_UPDATE_OPEN)!);
    state.apply(parseUserDataEvent(ALGO_UPDATE_STOP_NEW)!);
    expect(events.map((event) => event.kind)).toEqual(['POSITION_CHANGED']);
    state.apply(parseUserDataEvent(ALGO_UPDATE_STOP_TRIGGERED)!);
    state.apply(parseUserDataEvent(ALGO_UPDATE_STOP_FINISHED)!);
    expect(events.map((event) => event.kind)).toEqual(['POSITION_CHANGED', 'PROTECTIVE_FILL']);
    expect(events[1]).toMatchObject({
      symbol: 'ETHUSDT',
      order: {
        source: 'ALGO_UPDATE',
        conditional: true,
        clientOrderId: 'bot_sl_0123456789abcdef0123456789ab',
        orderId: '8886774',
        status: 'TRIGGERED',
        closePosition: true,
      },
    });
    // The position is about to change: no stream answer until its ACCOUNT_UPDATE.
    expect(state.position('ETHUSDT', 'LONG')).toBeUndefined();
    state.apply(parseUserDataEvent(ACCOUNT_UPDATE_CLOSED)!);
    expect(state.position('ETHUSDT', 'LONG')).toBeNull();
  });

  it('marks a reduce-only market close as non-conditional (not a stop fill)', () => {
    const now = { value: 1_700_000_000_000 };
    const state = seeded(now);
    const events: AccountStateEvent[] = [];
    state.onEvent((event) => events.push(event));
    state.apply(
      parseUserDataEvent({
        ...ORDER_TRADE_UPDATE_STOP_FILLED,
        o: {
          ...ORDER_TRADE_UPDATE_STOP_FILLED.o,
          c: 'bot_cl_0123456789abcdef0123456789',
          o: 'MARKET',
          ot: 'MARKET',
          cp: false,
          R: true,
        },
      })!,
    );
    expect(events[0]).toMatchObject({
      kind: 'PROTECTIVE_FILL',
      order: { source: 'ORDER_TRADE_UPDATE', conditional: false },
    });
  });

  it('is dirty after an order mutation until a newer ACCOUNT_UPDATE arrives', () => {
    const now = { value: 1_700_000_000_000 };
    const state = seeded(now);
    state.markDirty('ETHUSDT', 1_700_000_000_900);
    expect(state.position('ETHUSDT', 'LONG')).toBeUndefined();
    expect(state.usdt()).toBeUndefined();
    expect(state.accountView('ETHUSDT')).toBeUndefined();
    state.apply(parseUserDataEvent(ACCOUNT_UPDATE_OPEN)!); // E = ...001_000 ≥ mutation
    expect(state.position('ETHUSDT', 'LONG')?.qtyAbs).toBe(0.05);
    expect(state.usdt()).toBeDefined();
  });

  it('is fresh only while seeded, connected and recently synced', () => {
    const now = { value: 1_700_000_000_000 };
    const state = new AccountState(() => now.value);
    expect(state.isFresh(30_000)).toBe(false);
    const ready = seeded(now);
    expect(ready.isFresh(30_000)).toBe(true);
    now.value += 30_001;
    expect(ready.isFresh(30_000)).toBe(false);
    ready.apply(parseUserDataEvent(ACCOUNT_CONFIG_UPDATE_LEVERAGE)!);
    expect(ready.isFresh(30_000)).toBe(true);
    ready.setStreamHealthy(false);
    expect(ready.isFresh(30_000)).toBe(false);
  });
});

describe('real testnet ALGO_UPDATE lifecycle (re-run 2026-12-17)', () => {
  it('parses NEW/EXPIRED without ap/aq/act and with the extra ia field, no fill', () => {
    const state = seeded({ value: 1_797_526_300_000 });
    const events: AccountStateEvent[] = [];
    state.onEvent((event) => events.push(event));
    state.apply(parseUserDataEvent(TESTNET_ALGO_UPDATE_NEW)!);
    state.apply(parseUserDataEvent(TESTNET_ALGO_UPDATE_EXPIRED)!);
    // A stop expired because the position closed another way never reads as a stop fill.
    expect(events).toEqual([]);
    const updates = state.recentOrderUpdates('ETHUSDT');
    expect(updates.map((order) => order.status)).toEqual(['NEW', 'EXPIRED']);
    expect(updates.every((order) => order.avgPrice === 0 && order.filledQty === 0)).toBe(true);
  });

  it('OTU MARKET (c=bot_sl_) first, then TRIGGERING/TRIGGERED/FINISHED: a conditional fill', () => {
    const state = seeded({ value: 1_797_526_300_000 });
    const events: AccountStateEvent[] = [];
    state.onEvent((event) => events.push(event));
    state.apply(parseUserDataEvent(TESTNET_ALGO_UPDATE_NEW)!);
    state.apply(parseUserDataEvent(TESTNET_ORDER_TRADE_UPDATE_STOP_MARKET_FILLED)!);
    expect(events.map((event) => event.kind)).toEqual(['PROTECTIVE_FILL']);
    expect(events[0]).toMatchObject({
      order: {
        source: 'ORDER_TRADE_UPDATE',
        conditional: true,
        clientOrderId: 'bot_sl_d70e7410267fc1febfd53c33334e',
        orderType: 'MARKET',
        originalType: 'MARKET',
        avgPrice: 1476.2,
      },
    });
    state.apply(parseUserDataEvent(TESTNET_ALGO_UPDATE_TRIGGERING)!);
    expect(events).toHaveLength(1); // TRIGGERING carries no order yet
    state.apply(parseUserDataEvent(TESTNET_ALGO_UPDATE_TRIGGERED)!);
    state.apply(parseUserDataEvent(TESTNET_ALGO_UPDATE_FINISHED)!);
    expect(events.map((event) => event.kind)).toEqual(['PROTECTIVE_FILL', 'PROTECTIVE_FILL']);
    expect(events[1]).toMatchObject({
      order: { source: 'ALGO_UPDATE', orderId: '16900747662', status: 'TRIGGERED' },
    });
    const finished = state.recentOrderUpdates('ETHUSDT').at(-1)!;
    expect(finished).toMatchObject({ status: 'FINISHED', avgPrice: 1476.2, filledQty: 1.655 });
  });
});
