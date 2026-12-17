/**
 * Hand-written REST responses in the Binance USDⓈ-M Futures documented format
 * (developers.binance.com › Derivatives › USDⓈ-M Futures › REST API). Values are
 * illustrative; no recorded account data.
 */

export const SERVER_TIME = { serverTime: 1_499_827_319_559 };

export const EXCHANGE_INFO = {
  timezone: 'UTC',
  serverTime: 1_565_613_908_500,
  futuresType: 'U_MARGINED',
  rateLimits: [
    { rateLimitType: 'REQUEST_WEIGHT', interval: 'MINUTE', intervalNum: 1, limit: 2400 },
    { rateLimitType: 'ORDERS', interval: 'MINUTE', intervalNum: 1, limit: 1200 },
  ],
  exchangeFilters: [],
  assets: [{ asset: 'USDT', marginAvailable: true, autoAssetExchange: '-10000' }],
  symbols: [
    {
      symbol: 'BTCUSDT',
      pair: 'BTCUSDT',
      contractType: 'PERPETUAL',
      deliveryDate: 4_133_404_800_000,
      onboardDate: 1_569_398_400_000,
      status: 'TRADING',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      marginAsset: 'USDT',
      pricePrecision: 2,
      quantityPrecision: 3,
      filters: [
        { filterType: 'PRICE_FILTER', minPrice: '556.80', maxPrice: '4529764', tickSize: '0.10' },
        { filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '1000', stepSize: '0.001' },
        { filterType: 'MARKET_LOT_SIZE', minQty: '0.001', maxQty: '120', stepSize: '0.001' },
        { filterType: 'MAX_NUM_ORDERS', limit: 200 },
        { filterType: 'MIN_NOTIONAL', notional: '100' },
        {
          filterType: 'PERCENT_PRICE',
          multiplierUp: '1.0500',
          multiplierDown: '0.9500',
          multiplierDecimal: '4',
        },
      ],
      orderTypes: ['LIMIT', 'MARKET', 'STOP', 'STOP_MARKET', 'TAKE_PROFIT', 'TAKE_PROFIT_MARKET'],
      timeInForce: ['GTC', 'IOC', 'FOK', 'GTX'],
    },
  ],
};

export const DEPTH = {
  lastUpdateId: 1_027_024,
  E: 1_589_436_922_972,
  T: 1_589_436_922_959,
  bids: [['4.00000000', '431.00000000']],
  asks: [['4.00000200', '12.00000000']],
};

export const KLINES = [
  [
    1_499_040_000_000,
    '0.01634790',
    '0.80000000',
    '0.01575800',
    '0.01577100',
    '148976.11427815',
    1_499_644_799_999,
    '2434.19055334',
    308,
    '1756.87402397',
    '28.46694368',
    '17928899.62484339',
  ],
];

export const FUNDING_RATE = [
  {
    symbol: 'BTCUSDT',
    fundingRate: '-0.03750000',
    fundingTime: 1_570_608_000_000,
    markPrice: '34287.54619963',
  },
];

export const PREMIUM_INDEX = [
  {
    symbol: 'BTCUSDT',
    markPrice: '11793.63104562',
    indexPrice: '11781.80495970',
    estimatedSettlePrice: '11781.16138815',
    lastFundingRate: '0.00038246',
    interestRate: '0.00010000',
    nextFundingTime: 1_597_392_000_000,
    time: 1_597_370_495_002,
  },
];

export const ORDER = {
  clientOrderId: 'testOrder',
  cumQty: '0',
  cumQuote: '0',
  executedQty: '0',
  orderId: 22_542_179,
  avgPrice: '0.00000',
  origQty: '10',
  price: '0',
  reduceOnly: false,
  side: 'BUY',
  positionSide: 'SHORT',
  status: 'NEW',
  stopPrice: '9300',
  closePosition: false,
  symbol: 'BTCUSDT',
  timeInForce: 'GTD',
  type: 'TRAILING_STOP_MARKET',
  origType: 'TRAILING_STOP_MARKET',
  activatePrice: '9020',
  priceRate: '0.3',
  updateTime: 1_566_818_724_722,
  workingType: 'CONTRACT_PRICE',
  priceProtect: false,
  priceMatch: 'NONE',
  selfTradePreventionMode: 'NONE',
  goodTillDate: 1_693_207_680_000,
};

export const QUERY_ORDER = {
  avgPrice: '0.00000',
  clientOrderId: 'abc',
  cumQuote: '0',
  executedQty: '0',
  orderId: 1_917_641,
  origQty: '0.40',
  origType: 'TRAILING_STOP_MARKET',
  price: '0',
  reduceOnly: false,
  side: 'BUY',
  positionSide: 'SHORT',
  status: 'NEW',
  stopPrice: '9300',
  closePosition: false,
  symbol: 'BTCUSDT',
  time: 1_579_276_756_075,
  timeInForce: 'GTC',
  type: 'TRAILING_STOP_MARKET',
  activatePrice: '9020',
  priceRate: '0.3',
  updateTime: 1_579_276_756_075,
  workingType: 'CONTRACT_PRICE',
  priceProtect: false,
};

export const CANCEL_ALL = { code: 200, msg: 'The operation of cancel all open order is done.' };

export const POSITION_RISK_V2 = [
  {
    entryPrice: '0.00000',
    breakEvenPrice: '0.0',
    marginType: 'isolated',
    isAutoAddMargin: 'false',
    isolatedMargin: '0.00000000',
    leverage: '10',
    liquidationPrice: '0',
    markPrice: '6679.50671178',
    maxNotionalValue: '20000000',
    positionAmt: '0.000',
    notional: '0',
    isolatedWallet: '0',
    symbol: 'BTCUSDT',
    unRealizedProfit: '0.00000000',
    positionSide: 'BOTH',
    updateTime: 0,
  },
];

export const LEVERAGE_BRACKET = [
  {
    symbol: 'ETHUSDT',
    notionalCoef: 1.5,
    brackets: [
      {
        bracket: 1,
        initialLeverage: 75,
        notionalCap: 10_000,
        notionalFloor: 0,
        maintMarginRatio: 0.0065,
        cum: 0,
      },
    ],
  },
];

export const BALANCE_V2 = [
  {
    accountAlias: 'SgsR',
    asset: 'USDT',
    balance: '122607.35137903',
    crossWalletBalance: '23.72469206',
    crossUnPnl: '0.00000000',
    availableBalance: '23.72469206',
    maxWithdrawAmount: '23.72469206',
    marginAvailable: true,
    updateTime: 1_617_939_110_373,
  },
];

export const ACCOUNT_V2 = {
  feeTier: 0,
  canTrade: true,
  canDeposit: true,
  canWithdraw: true,
  updateTime: 0,
  multiAssetsMargin: false,
  tradeGroupId: -1,
  totalInitialMargin: '0.00000000',
  totalMaintMargin: '0.00000000',
  totalWalletBalance: '23.72469206',
  totalUnrealizedProfit: '0.00000000',
  totalMarginBalance: '23.72469206',
  availableBalance: '23.72469206',
  maxWithdrawAmount: '23.72469206',
  assets: [
    {
      asset: 'USDT',
      walletBalance: '23.72469206',
      unrealizedProfit: '0.00000000',
      marginBalance: '23.72469206',
      maintMargin: '0.00000000',
      initialMargin: '0.00000000',
      availableBalance: '23.72469206',
      maxWithdrawAmount: '23.72469206',
      marginAvailable: true,
      updateTime: 1_625_474_304_765,
    },
  ],
  positions: [
    {
      symbol: 'BTCUSDT',
      initialMargin: '0',
      maintMargin: '0',
      unrealizedProfit: '0.00000000',
      positionInitialMargin: '0',
      openOrderInitialMargin: '0',
      leverage: '100',
      isolated: true,
      entryPrice: '0.00000',
      maxNotional: '250000',
      bidNotional: '0',
      askNotional: '0',
      positionSide: 'BOTH',
      positionAmt: '0',
      updateTime: 0,
    },
  ],
};

export const USER_TRADES = [
  {
    buyer: false,
    commission: '-0.07819010',
    commissionAsset: 'USDT',
    id: 698_759,
    maker: false,
    orderId: 25_851_813,
    price: '7819.01',
    qty: '0.002',
    quoteQty: '15.63802',
    realizedPnl: '-0.91539999',
    side: 'SELL',
    positionSide: 'SHORT',
    symbol: 'BTCUSDT',
    time: 1_569_514_978_020,
  },
];

export const INCOME = [
  {
    symbol: '',
    incomeType: 'TRANSFER',
    income: '-0.37500000',
    asset: 'USDT',
    info: 'TRANSFER',
    time: 1_570_608_000_000,
    tranId: 9_689_322_392,
    tradeId: '',
  },
  {
    symbol: 'BTCUSDT',
    incomeType: 'COMMISSION',
    income: '-0.01000000',
    asset: 'USDT',
    info: 'COMMISSION',
    time: 1_570_636_800_000,
    tranId: 9_689_322_392,
    tradeId: '2059192',
  },
];

export const POSITION_MODE = { dualSidePosition: true };
export const CODE_OK = { code: 200, msg: 'success' };
export const LEVERAGE = { leverage: 21, maxNotionalValue: '1000000', symbol: 'BTCUSDT' };
export const LISTEN_KEY = {
  listenKey: 'pqia91ma19a5s61cv6a81va65sdf19v8a65a1a5s61cv6a81va65sdf19v8a65a1',
};
export const COMMISSION_RATE = {
  symbol: 'BTCUSDT',
  makerCommissionRate: '0.0002',
  takerCommissionRate: '0.0004',
};

/** Error bodies (HTTP status, body). */
export const ERRORS = {
  timestamp: {
    status: 400,
    body: '{"code":-1021,"msg":"Timestamp for this request is outside of the recvWindow."}',
  },
  wouldTrigger: { status: 400, body: '{"code":-2021,"msg":"Order would immediately trigger."}' },
  marginInsufficient: { status: 400, body: '{"code":-2019,"msg":"Margin is insufficient."}' },
  percentPrice: {
    status: 400,
    body: '{"code":-4131,"msg":"The counterparty\'s best price does not meet the PERCENT_PRICE filter limit."}',
  },
  tooManyRequests: {
    status: 429,
    body: '{"code":-1003,"msg":"Too many requests; current limit of IP(127.0.0.1) is 2400 requests per minute. Please use the websocket for live updates to avoid polling the API."}',
  },
  banned: {
    status: 418,
    body: '{"code":-1003,"msg":"Way too many requests; IP(127.0.0.1) banned until 1700000060000. Please use the websocket for live updates to avoid bans."}',
  },
  gatewayHtml: { status: 502, body: '<html><body>502 Bad Gateway</body></html>' },
};
