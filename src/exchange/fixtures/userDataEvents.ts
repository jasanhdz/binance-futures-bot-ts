/**
 * Hand-written user-data stream events in the Binance USDT-M documented format
 * (developers.binance.com › Derivatives › USDⓈ-M Futures › User Data Streams).
 * Values are illustrative; no recorded account data.
 */

/** Entry fill: ETHUSDT long 0.050 @ 2000.00, isolated. */
export const ACCOUNT_UPDATE_OPEN = {
  e: 'ACCOUNT_UPDATE',
  E: 1_700_000_001_000,
  T: 1_700_000_000_999,
  a: {
    m: 'ORDER',
    B: [{ a: 'USDT', wb: '1000.00000000', cw: '979.95000000', bc: '0' }],
    P: [
      {
        s: 'ETHUSDT',
        pa: '0.050',
        ep: '2000.00',
        bep: '2000.4',
        cr: '0',
        up: '0.00000000',
        mt: 'isolated',
        iw: '20.00000000',
        ps: 'BOTH',
      },
    ],
  },
};

/** Stop fill: ETHUSDT flat again; realized loss reflected in the wallet. */
export const ACCOUNT_UPDATE_CLOSED = {
  e: 'ACCOUNT_UPDATE',
  E: 1_700_000_061_000,
  T: 1_700_000_060_999,
  a: {
    m: 'ORDER',
    B: [{ a: 'USDT', wb: '994.90000000', cw: '994.90000000', bc: '0' }],
    P: [
      {
        s: 'ETHUSDT',
        pa: '0',
        ep: '0.00000',
        bep: '0',
        cr: '-5.1',
        up: '0',
        mt: 'isolated',
        iw: '0',
        ps: 'BOTH',
      },
    ],
  },
};

/** The protective STOP_MARKET (closePosition) traded. */
export const ORDER_TRADE_UPDATE_STOP_FILLED = {
  e: 'ORDER_TRADE_UPDATE',
  E: 1_700_000_060_998,
  T: 1_700_000_060_997,
  o: {
    s: 'ETHUSDT',
    c: 'bot_sl_0123456789abcdef0123456789ab',
    S: 'SELL',
    o: 'MARKET',
    f: 'GTC',
    q: '0.050',
    p: '0',
    ap: '1898.00',
    sp: '1900.00',
    x: 'TRADE',
    X: 'FILLED',
    i: 8_886_774,
    l: '0.050',
    z: '0.050',
    L: '1898.00',
    N: 'USDT',
    n: '0.04745000',
    T: 1_700_000_060_997,
    t: 123_456,
    b: '0',
    a: '0',
    m: false,
    R: true,
    wt: 'MARK_PRICE',
    ot: 'STOP_MARKET',
    ps: 'BOTH',
    cp: true,
    rp: '-5.10000000',
  },
};

/** A new entry order acknowledged (no fill yet). */
export const ORDER_TRADE_UPDATE_NEW = {
  e: 'ORDER_TRADE_UPDATE',
  E: 1_700_000_000_500,
  T: 1_700_000_000_499,
  o: {
    s: 'ETHUSDT',
    c: 'se_0123456789abcdef0123456789abcdef0',
    S: 'BUY',
    o: 'MARKET',
    f: 'GTC',
    q: '0.050',
    p: '0',
    ap: '0',
    sp: '0',
    x: 'NEW',
    X: 'NEW',
    i: 8_886_770,
    l: '0',
    z: '0',
    L: '0',
    T: 1_700_000_000_499,
    t: 0,
    R: false,
    wt: 'CONTRACT_PRICE',
    ot: 'MARKET',
    ps: 'BOTH',
    cp: false,
    rp: '0',
  },
};

export const ACCOUNT_CONFIG_UPDATE_LEVERAGE = {
  e: 'ACCOUNT_CONFIG_UPDATE',
  E: 1_700_000_000_100,
  T: 1_700_000_000_099,
  ac: { s: 'ETHUSDT', l: 4 },
};

export const LISTEN_KEY_EXPIRED = {
  e: 'listenKeyExpired',
  E: '1700000100000',
  listenKey: 'OfYGbUzi3PraNagEkdKuFwUHn48brFsItTdsuiIXrucEvD0rhRXZ7I6URWfE8YE8',
};

/**
 * Algo-service conditional stop lifecycle (`ALGO_UPDATE`): the bot's closePosition
 * STOP_MARKET triggered and its market order (`ai`) filled.
 */
export const ALGO_UPDATE_STOP_NEW = {
  e: 'ALGO_UPDATE',
  T: 1_700_000_002_000,
  E: 1_700_000_002_001,
  o: {
    caid: 'bot_sl_0123456789abcdef0123456789ab',
    aid: 2_146_760,
    at: 'CONDITIONAL',
    o: 'STOP_MARKET',
    s: 'ETHUSDT',
    S: 'SELL',
    ps: 'BOTH',
    f: 'GTC',
    q: '0',
    X: 'NEW',
    ai: '',
    ap: '0.00000',
    aq: '0.00000',
    act: '0',
    tp: '1900.00',
    p: '0',
    V: 'EXPIRE_MAKER',
    wt: 'MARK_PRICE',
    pm: 'NONE',
    cp: true,
    pP: false,
    R: false,
    tt: 0,
    gtd: 0,
    rm: '',
  },
};

export const ALGO_UPDATE_STOP_TRIGGERED = {
  ...ALGO_UPDATE_STOP_NEW,
  T: 1_700_000_060_990,
  E: 1_700_000_060_991,
  o: { ...ALGO_UPDATE_STOP_NEW.o, X: 'TRIGGERED', ai: '8886774' },
};

export const ALGO_UPDATE_STOP_FINISHED = {
  ...ALGO_UPDATE_STOP_NEW,
  T: 1_700_000_060_999,
  E: 1_700_000_061_000,
  o: { ...ALGO_UPDATE_STOP_NEW.o, X: 'FINISHED', ai: '8886774', ap: '1898.00', aq: '0.050' },
};

/**
 * Real testnet shapes (re-run of 2026-12-17, ETHUSDT SHORT stop 16:53:22, raw events from a
 * passive listener; docs/testnet-validation-2026-12.md, "ALGO_UPDATE real frente al código").
 * Differences with the documented fixtures above: `NEW`/`TRIGGERING`/`EXPIRED` carry no
 * `ap`/`aq`/`act`; `q` is "0" until `TRIGGERED`; there is an extra `ia` and no `rm`; `tt`
 * carries the trigger time. The triggered stop's MARKET order arrives by
 * ORDER_TRADE_UPDATE BEFORE the ALGO_UPDATE, with `c` = the stop's `caid` (`bot_sl_…`) and
 * `o`/`ot` = MARKET (not STOP_MARKET).
 */
const TESTNET_STOP_CAID = 'bot_sl_d70e7410267fc1febfd53c33334e';

export const TESTNET_ALGO_UPDATE_NEW = {
  e: 'ALGO_UPDATE',
  T: 1_797_526_340_000,
  E: 1_797_526_340_004,
  o: {
    caid: TESTNET_STOP_CAID,
    aid: 1_000_000_332_977_403,
    at: 'CONDITIONAL',
    o: 'STOP_MARKET',
    s: 'ETHUSDT',
    S: 'BUY',
    ps: 'BOTH',
    f: 'GTC',
    q: '0',
    X: 'NEW',
    tp: '1481.25',
    p: '0',
    V: 'EXPIRE_MAKER',
    wt: 'MARK_PRICE',
    pm: 'NONE',
    cp: true,
    pP: false,
    R: true,
    tt: 0,
    gtd: 0,
    ia: false,
  },
};

export const TESTNET_ALGO_UPDATE_TRIGGERING = {
  ...TESTNET_ALGO_UPDATE_NEW,
  T: 1_797_526_402_061,
  E: 1_797_526_402_063,
  o: { ...TESTNET_ALGO_UPDATE_NEW.o, X: 'TRIGGERING', tt: 1_797_526_402_061 },
};

export const TESTNET_ALGO_UPDATE_TRIGGERED = {
  ...TESTNET_ALGO_UPDATE_NEW,
  T: 1_797_526_402_070,
  E: 1_797_526_402_072,
  o: {
    ...TESTNET_ALGO_UPDATE_NEW.o,
    X: 'TRIGGERED',
    q: '1.655',
    ai: '16900747662',
    act: 'MARKET',
    tt: 1_797_526_402_061,
  },
};

/** Verbatim from the testnet listener (16:53:22). */
export const TESTNET_ALGO_UPDATE_FINISHED = {
  e: 'ALGO_UPDATE',
  T: 1_797_526_402_074,
  E: 1_797_526_402_078,
  o: {
    caid: TESTNET_STOP_CAID,
    aid: 1_000_000_332_977_403,
    at: 'CONDITIONAL',
    o: 'STOP_MARKET',
    s: 'ETHUSDT',
    S: 'BUY',
    ps: 'BOTH',
    f: 'GTC',
    q: '1.655',
    X: 'FINISHED',
    ai: '16900747662',
    ap: '1476.2',
    aq: '1.655',
    act: 'MARKET',
    tp: '1481.25',
    p: '0',
    V: 'EXPIRE_MAKER',
    wt: 'MARK_PRICE',
    pm: 'NONE',
    cp: true,
    pP: false,
    R: true,
    tt: 1_797_526_402_061,
    gtd: 0,
    ia: false,
  },
};

/** A closePosition stop whose position was closed another way: EXPIRED, not CANCELED. */
export const TESTNET_ALGO_UPDATE_EXPIRED = {
  ...TESTNET_ALGO_UPDATE_NEW,
  T: 1_797_526_500_000,
  E: 1_797_526_500_002,
  o: { ...TESTNET_ALGO_UPDATE_NEW.o, X: 'EXPIRED' },
};

/**
 * The triggered stop's MARKET order, first on the stream (before the ALGO_UPDATE). Only
 * `c`, `o` and `ot` were recorded from this event; the other fields follow the
 * documented ORDER_TRADE_UPDATE shape. No `cp`: identity alone must mark it conditional.
 */
export const TESTNET_ORDER_TRADE_UPDATE_STOP_MARKET_FILLED = {
  e: 'ORDER_TRADE_UPDATE',
  E: 1_797_526_402_071,
  T: 1_797_526_402_070,
  o: {
    s: 'ETHUSDT',
    c: TESTNET_STOP_CAID,
    S: 'BUY',
    o: 'MARKET',
    f: 'GTC',
    q: '1.655',
    p: '0',
    ap: '1476.2',
    sp: '0',
    x: 'TRADE',
    X: 'FILLED',
    i: 16_900_747_662,
    l: '1.655',
    z: '1.655',
    L: '1476.2',
    N: 'USDT',
    n: '0.97724440',
    T: 1_797_526_402_070,
    t: 765_432,
    b: '0',
    a: '0',
    m: false,
    R: true,
    wt: 'CONTRACT_PRICE',
    ot: 'MARKET',
    ps: 'BOTH',
    rp: '0.30000000',
  },
};
