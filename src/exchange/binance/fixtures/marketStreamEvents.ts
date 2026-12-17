/**
 * Hand-written market stream payloads in the Binance USDⓈ-M Futures documented
 * format (developers.binance.com › Derivatives › USDⓈ-M Futures › WebSocket Market
 * Streams), wrapped in the combined-stream envelope `{ stream, data }`.
 */

export const AGG_TRADE = {
  stream: 'btcusdt@aggTrade',
  data: {
    e: 'aggTrade',
    E: 123_456_789,
    s: 'BTCUSDT',
    a: 5_933_014,
    p: '0.001',
    q: '100',
    f: 100,
    l: 105,
    T: 123_456_785,
    m: true,
  },
};

export const DEPTH_UPDATE = {
  stream: 'btcusdt@depth@100ms',
  data: {
    e: 'depthUpdate',
    E: 123_456_789,
    T: 123_456_788,
    s: 'BTCUSDT',
    U: 157,
    u: 160,
    pu: 149,
    b: [['0.0024', '10']],
    a: [['0.0026', '100']],
  },
};

export const KLINE = {
  stream: 'btcusdt@kline_1m',
  data: {
    e: 'kline',
    E: 1_638_747_660_000,
    s: 'BTCUSDT',
    k: {
      t: 1_638_747_660_000,
      T: 1_638_747_719_999,
      s: 'BTCUSDT',
      i: '1m',
      f: 100,
      L: 200,
      o: '0.0010',
      c: '0.0020',
      h: '0.0025',
      l: '0.0015',
      v: '1000',
      n: 100,
      x: false,
      q: '1.0000',
      V: '500',
      Q: '0.500',
      B: '123456',
    },
  },
};
