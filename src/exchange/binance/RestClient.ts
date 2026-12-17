/**
 * Minimal Binance USDT-M REST transport over the global `fetch`.
 *
 * Three security levels, as in the Binance docs:
 *  - `public`: no headers;
 *  - `keyed` (USER_STREAM): `X-MBX-APIKEY` header, no signature;
 *  - `signed` (TRADE / USER_DATA): `X-MBX-APIKEY` + `timestamp` + HMAC-SHA256
 *    `signature` of the exact encoded parameter string.
 *
 * Parameters are encoded in insertion order (`encodeURIComponent`), `timestamp` is
 * appended last and the signature is computed over that exact string. GET/DELETE/PUT
 * send them in the query string; POST sends them as an
 * `application/x-www-form-urlencoded` body. `undefined` values are omitted.
 *
 * The transport does not queue, pace or retry: request priority, the shared weight
 * budget, 418/429 bans, `recvWindow` and -1021 recovery are applied by the caller
 * (BinanceExchange.enqueue, SignedClient, ServerClock). A non-2xx answer becomes a
 * `BinanceApiError` with the Binance code.
 */
import { createHmac } from 'node:crypto';
import { BinanceApiError } from './errors';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
export type ParamValue = string | number | boolean | undefined;
export type RequestParams = Record<string, ParamValue>;
export type SecurityType = 'public' | 'keyed' | 'signed';

export interface RestClientOptions {
  /** e.g. https://fapi.binance.com (no trailing slash needed). */
  baseUrl: string;
  apiKey?: string;
  apiSecret?: string;
  /** Timestamp source for signed requests (ServerClock.now). Default Date.now. */
  now?: () => number;
  /** Injected fetch (tests). Default: the global fetch, read at call time. */
  fetch?: typeof fetch;
}

export interface RequestOptions {
  /** Prefix of the error message (default `<METHOD> <path>`). */
  label?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** `k=v&k2=v2` with encodeURIComponent, insertion order, undefined values skipped. */
export function encodeParams(params: RequestParams): string {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
}

/** HMAC-SHA256 hex signature of the exact parameter string. */
export function signPayload(payload: string, apiSecret: string): string {
  return createHmac('sha256', apiSecret).update(payload).digest('hex');
}

/**
 * JSON.parse that keeps integers beyond 2^53 exact as decimal strings (Binance ids
 * are numbers in the JSON). Uses the reviver `context.source` (Node >= 21); on
 * runtimes without it the value stays a (possibly rounded) number.
 */
export function parseBinanceJson(text: string): unknown {
  if (!text) return undefined;
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value) &&
    typeof context?.source === 'string' &&
    /^-?\d+$/.test(context.source)
      ? context.source
      : value,
  );
}

export class BinanceRestClient {
  private readonly baseUrl: string;

  constructor(private readonly options: RestClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
  }

  public<T>(
    method: HttpMethod,
    path: string,
    params: RequestParams = {},
    options: RequestOptions = {},
  ): Promise<T> {
    return this.send<T>('public', method, path, params, options);
  }

  keyed<T>(
    method: HttpMethod,
    path: string,
    params: RequestParams = {},
    options: RequestOptions = {},
  ): Promise<T> {
    return this.send<T>('keyed', method, path, params, options);
  }

  /** Signed request: `timestamp` is taken at dispatch (every retry gets a fresh one). */
  signed<T>(
    method: HttpMethod,
    path: string,
    params: RequestParams = {},
    options: RequestOptions = {},
  ): Promise<T> {
    return this.send<T>('signed', method, path, params, options);
  }

  /** Builds URL, headers and body exactly as sent (exposed for tests). */
  buildRequest(
    security: SecurityType,
    method: HttpMethod,
    path: string,
    params: RequestParams,
  ): { url: string; init: { method: HttpMethod; headers: Record<string, string>; body?: string } } {
    let payload = encodeParams(params);
    if (security === 'signed') {
      // No local credential check: keyless sessions use PublicOnlyExchange, and a
      // missing key is reported by Binance (-2014/-2015) like any other rejection.
      const timestamp = Math.round((this.options.now ?? Date.now)());
      payload = payload ? `${payload}&timestamp=${timestamp}` : `timestamp=${timestamp}`;
      payload = `${payload}&signature=${signPayload(payload, this.options.apiSecret ?? '')}`;
    }
    const headers: Record<string, string> = {};
    if (security !== 'public') headers['X-MBX-APIKEY'] = this.options.apiKey ?? '';
    const url = `${this.baseUrl}${path}`;
    if (method === 'POST') {
      if (payload) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      return { url, init: { method, headers, ...(payload ? { body: payload } : {}) } };
    }
    return { url: payload ? `${url}?${payload}` : url, init: { method, headers } };
  }

  private async send<T>(
    security: SecurityType,
    method: HttpMethod,
    path: string,
    params: RequestParams,
    options: RequestOptions,
  ): Promise<T> {
    const { url, init } = this.buildRequest(security, method, path, params);
    const signal = combineSignals(
      options.signal,
      options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
    );
    const fetcher = this.options.fetch ?? fetch;
    const response = await fetcher(url, { ...init, ...(signal ? { signal } : {}) });
    const text = await response.text();
    if (!response.ok)
      throw new BinanceApiError({
        label: options.label ?? `${method} ${path}`,
        status: response.status,
        body: text,
        method,
        path,
        retryAfter: response.headers?.get?.('retry-after'),
      });
    return parseBinanceJson(text) as T;
  }
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (present.length <= 1) return present[0];
  return AbortSignal.any(present);
}
