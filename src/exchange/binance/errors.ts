/**
 * Typed Binance REST errors.
 *
 * Binance answers a rejected request with an HTTP status and a JSON body
 * `{"code":-2021,"msg":"Order would immediately trigger."}`; proxies and bans may
 * answer with HTML or an empty body. `BinanceApiError` keeps every field the
 * existing error predicates read, so they work unchanged:
 *
 *  - `code` and `response.data.code` (ServerClock.isTimestampError, MetadataCache,
 *    the durable entry/stop rejection classifiers, -2013 unknown order);
 *  - `status`, `response.status` and `retryAfter` (rate-limit.parseRateLimitError);
 *  - `message` = `<label>: <status> <raw body>`, so substring checks on the Binance
 *    `msg` ("No need to change margin type", "position side") still match.
 *
 * The path kept on the error never contains the query string (it carries the
 * signature and the timestamp).
 */

/** Binance error codes the bot reacts to. */
export const BinanceErrorCode = {
  /** Too many requests (weight); usually with HTTP 429. */
  TOO_MANY_REQUESTS: -1003,
  /** Timestamp outside recvWindow or ahead of server time. */
  INVALID_TIMESTAMP: -1021,
  /** Signature invalid (wrong secret or encoding). */
  INVALID_SIGNATURE: -1022,
  /** listenKey does not exist (expired). */
  INVALID_LISTEN_KEY: -1125,
  /** Precision over the symbol's step/tick. */
  BAD_PRECISION: -1111,
  /** New order rejected (generic). */
  NEW_ORDER_REJECTED: -2010,
  /** Unknown order sent (cancel/query of an order that does not exist). */
  UNKNOWN_ORDER: -2013,
  /** Margin is insufficient. */
  MARGIN_INSUFFICIENT: -2019,
  /** Order would immediately trigger (stop already through the mark price). */
  ORDER_WOULD_IMMEDIATELY_TRIGGER: -2021,
  /** ReduceOnly order rejected. */
  REDUCE_ONLY_REJECT: -2022,
  /** Exceeded the maximum allowable position at current leverage. */
  MAX_POSITION_AT_LEVERAGE: -2027,
  /** No need to change margin type. */
  NO_NEED_TO_CHANGE_MARGIN_TYPE: -4046,
  /** Position side does not match the account's position mode. */
  POSITION_SIDE_MISMATCH: -4061,
  /** A close-position stop already exists for this side. */
  CLOSE_POSITION_STOP_EXISTS: -4130,
  /** Counterparty best price does not meet PERCENT_PRICE (market order rejected). */
  PERCENT_PRICE_COUNTERPARTY: -4131,
} as const;

export type BinanceErrorKind =
  /** HTTP 418: the IP is banned (after repeated 429s). */
  | 'ip_banned'
  /** HTTP 429 or -1003: back off. */
  | 'rate_limited'
  /** -1021: re-sync the server clock. */
  | 'timestamp'
  /** -1022 / 401: credentials or signing problem. */
  | 'auth'
  /** 5xx or a body without a Binance code: unknown outcome, the request may have run. */
  | 'server'
  /** Any other definitive Binance rejection (4xx with a code). */
  | 'rejected';

export interface BinanceErrorInit {
  label: string;
  status: number;
  body: string;
  method: string;
  /** Path only (no query string). */
  path: string;
  retryAfter?: string | null;
}

export class BinanceApiError extends Error {
  readonly status: number;
  /** Binance error code from the body, when it is JSON with a numeric code. */
  readonly code?: number;
  /** Binance `msg` from the body, or the raw body when it is not JSON. */
  readonly msg: string;
  readonly method: string;
  readonly path: string;
  /** Raw `Retry-After` header (seconds), when present. */
  readonly retryAfter?: string;
  /** Legacy view read by the existing predicates (`response.data.code`, `response.status`). */
  readonly response: { status: number; data: { code?: number; msg: string } };

  constructor(init: BinanceErrorInit) {
    super(`${init.label}: ${init.status} ${init.body}`);
    this.name = 'BinanceApiError';
    const parsed = parseErrorBody(init.body);
    this.status = init.status;
    if (parsed.code !== undefined) this.code = parsed.code;
    this.msg = parsed.msg;
    this.method = init.method;
    this.path = init.path;
    if (init.retryAfter) this.retryAfter = init.retryAfter;
    this.response = {
      status: init.status,
      data: { msg: parsed.msg, ...(parsed.code !== undefined ? { code: parsed.code } : {}) },
    };
  }

  get kind(): BinanceErrorKind {
    return classifyBinanceError(this.status, this.code);
  }
}

function parseErrorBody(body: string): { code?: number; msg: string } {
  try {
    const parsed = JSON.parse(body) as { code?: unknown; msg?: unknown } | null;
    if (parsed && typeof parsed === 'object') {
      const code = typeof parsed.code === 'number' ? parsed.code : undefined;
      const msg = typeof parsed.msg === 'string' ? parsed.msg : body;
      return { code, msg };
    }
  } catch {
    /* not JSON (proxy/HTML error page) */
  }
  return { msg: body };
}

export function classifyBinanceError(status: number, code?: number): BinanceErrorKind {
  if (status === 418) return 'ip_banned';
  if (status === 429 || code === BinanceErrorCode.TOO_MANY_REQUESTS) return 'rate_limited';
  if (code === BinanceErrorCode.INVALID_TIMESTAMP) return 'timestamp';
  if (status === 401 || code === BinanceErrorCode.INVALID_SIGNATURE) return 'auth';
  if (status >= 500 || code === undefined) return 'server';
  return 'rejected';
}

/** Binance code of any error shape the bot handles (`code` or `response.data.code`). */
export function binanceErrorCode(error: unknown): number | undefined {
  const value = error as { code?: unknown; response?: { data?: { code?: unknown } } } | null;
  for (const candidate of [value?.code, value?.response?.data?.code]) {
    const code = typeof candidate === 'string' ? Number(candidate) : candidate;
    if (typeof code === 'number' && Number.isInteger(code) && code < 0) return code;
  }
  return undefined;
}
