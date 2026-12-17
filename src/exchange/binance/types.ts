/**
 * Response shapes of the USDT-M endpoints the bot uses (Binance USDⓈ-M Futures API
 * docs). Decimal values are strings as Binance sends them; only the fields the bot
 * reads are listed, the objects carry every field Binance returns.
 */

export type OrderSide = 'BUY' | 'SELL';
export type PositionSide = 'BOTH' | 'LONG' | 'SHORT';
/** Large ids (beyond 2^53) arrive as decimal strings, see parseBinanceJson. */
export type BinanceId = number | string;

export interface ServerTimeResponse {
  serverTime: number;
}

export interface ExchangeInfoFilter {
  filterType: string;
  [key: string]: unknown;
}

export interface ExchangeInfoSymbol {
  symbol: string;
  status: string;
  contractType?: string;
  pricePrecision?: number;
  quantityPrecision?: number;
  filters: ExchangeInfoFilter[];
  [key: string]: unknown;
}

export interface ExchangeInfoResponse {
  timezone: string;
  serverTime: number;
  rateLimits: Array<{
    rateLimitType: string;
    interval: string;
    intervalNum: number;
    limit: number;
  }>;
  symbols: ExchangeInfoSymbol[];
  [key: string]: unknown;
}

/** GET /fapi/v1/depth as returned by Binance. */
export interface DepthResponse {
  lastUpdateId: number;
  E?: number;
  T?: number;
  bids: Array<[string, string]>;
  asks: Array<[string, string]>;
}

/** Depth levels as the client hands them out (binance-api-node compatible). */
export interface BookLevel {
  price: string;
  quantity: string;
}

export interface OrderBook {
  lastUpdateId: number;
  bids: BookLevel[];
  asks: BookLevel[];
}

/** GET /fapi/v1/klines row: [openTime, open, high, low, close, volume, closeTime, quoteVolume, trades, takerBuyBase, takerBuyQuote, ignore]. */
export type KlineRow = [
  number,
  string,
  string,
  string,
  string,
  string,
  number,
  string,
  number,
  string,
  string,
  string?,
];

/**
 * Kline as the client hands it out. Field names kept from binance-api-node:
 * `baseAssetVolume` is the TAKER BUY base volume (kline index 9) and
 * `quoteAssetVolume` the taker buy quote volume (index 10).
 */
export interface CandleChartResult {
  openTime: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  closeTime: number;
  quoteVolume: string;
  trades: number;
  baseAssetVolume: string;
  quoteAssetVolume: string;
}

export interface FundingRateResult {
  symbol: string;
  fundingRate: string;
  fundingTime: number;
  markPrice?: string;
}

/** GET /fapi/v1/premiumIndex (all symbols). */
export interface MarkPriceResult {
  symbol: string;
  markPrice: string;
  indexPrice: string;
  estimatedSettlePrice?: string;
  lastFundingRate: string;
  nextFundingTime: number;
  interestRate?: string;
  time: number;
}

export interface LeverageBracket {
  bracket: number;
  initialLeverage: number;
  notionalCap: number;
  notionalFloor: number;
  maintMarginRatio: number;
  cum: number;
}

export interface LeverageBracketResult {
  symbol: string;
  notionalCoef?: number;
  brackets: LeverageBracket[];
}

export interface PositionModeResult {
  dualSidePosition: boolean;
}

export interface CodeMsgResult {
  code: number;
  msg: string;
}

export interface LeverageResult {
  leverage: number;
  maxNotionalValue: string;
  symbol: string;
}

export interface BalanceResult {
  accountAlias?: string;
  asset: string;
  balance: string;
  crossWalletBalance?: string;
  crossUnPnl?: string;
  availableBalance: string;
  maxWithdrawAmount?: string;
  marginAvailable?: boolean;
  updateTime?: number;
}

export interface AccountAsset {
  asset: string;
  walletBalance: string;
  unrealizedProfit: string;
  marginBalance: string;
  availableBalance: string;
  [key: string]: unknown;
}

export interface AccountPosition {
  symbol: string;
  positionSide: PositionSide;
  positionAmt: string;
  entryPrice: string;
  unrealizedProfit: string;
  leverage: string;
  isolated: boolean;
  isolatedWallet: string;
  [key: string]: unknown;
}

/** GET /fapi/v2/account. */
export interface AccountInfoResult {
  canTrade: boolean;
  multiAssetsMargin?: boolean;
  totalWalletBalance: string;
  availableBalance: string;
  assets: AccountAsset[];
  positions: AccountPosition[];
  [key: string]: unknown;
}

/** GET /fapi/v2/positionRisk row. */
export interface PositionRiskResult {
  symbol: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  liquidationPrice: string;
  leverage: string;
  marginType: 'isolated' | 'cross' | string;
  isolatedMargin: string;
  isolatedWallet?: string;
  positionSide: PositionSide;
  notional?: string;
  updateTime: number;
  [key: string]: unknown;
}

/** Order object of POST/GET/DELETE /fapi/v1/order, openOrders and allOrders. */
export interface FuturesOrderResult {
  orderId: BinanceId;
  symbol: string;
  status: string;
  clientOrderId: string;
  price: string;
  avgPrice: string;
  origQty: string;
  executedQty: string;
  cumQuote?: string;
  timeInForce: string;
  type: string;
  origType?: string;
  reduceOnly: boolean;
  closePosition: boolean;
  side: OrderSide;
  positionSide: PositionSide;
  stopPrice: string;
  workingType: string;
  priceProtect?: boolean;
  /** Creation time (GET order / openOrders / allOrders; absent on POST answers). */
  time: number;
  updateTime: number;
  [key: string]: unknown;
}

export interface CancelAllOpenOrdersResult {
  code: number | string;
  msg: string;
}

export interface UserTradeResult {
  symbol: string;
  /** Number in practice; an id beyond 2^53 would arrive as a string and fail the safe-integer checks. */
  id: number;
  orderId: BinanceId;
  side: OrderSide;
  price: string;
  qty: string;
  realizedPnl: string;
  quoteQty: string;
  commission: string;
  commissionAsset: string;
  time: number;
  positionSide: PositionSide;
  buyer: boolean;
  maker: boolean;
  [key: string]: unknown;
}

export interface IncomeResult {
  symbol: string;
  incomeType: string;
  income: string;
  asset: string;
  info: string;
  time: number;
  tranId: BinanceId;
  tradeId: string;
}

export interface ListenKeyResult {
  listenKey: string;
}

export interface CommissionRateResult {
  symbol: string;
  makerCommissionRate: string;
  takerCommissionRate: string;
}
