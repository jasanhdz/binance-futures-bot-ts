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
