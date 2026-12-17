import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { BinanceRestClient, encodeParams, parseBinanceJson, signPayload } from './RestClient';
import { BinanceApiError, binanceErrorCode, classifyBinanceError } from './errors';
import { ERRORS } from './fixtures/restResponses';
import { isTimestampError, ServerClock, withTimestampRecovery } from '../ServerClock';
import { invalidationFor } from '../MetadataCache';
import {
  getRateLimitUntil,
  noteRateLimitFromError,
  parseRateLimitError,
  resetRateLimitStateForTests,
} from '../rate-limit';
import { definiteStopRejectionCode } from '../../execution/DurableStopCoordinator';
import { definiteEntryRejectionCode } from '../../execution/DurableEntryCoordinator';

// Binance API docs (SIGNED endpoint example), HMAC SHA256.
const DOC_SECRET = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
const DOC_QUERY =
  'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
const DOC_SIGNATURE = 'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71';

type FetchCall = [string, RequestInit];

function reply(status: number, body: string, headers: Record<string, string> = {}) {
  return new Response(body, { status, headers });
}

function client(fetcher: (...args: FetchCall) => Promise<Response>, now = () => 1_499_827_319_559) {
  return new BinanceRestClient({
    baseUrl: 'https://fapi.example/',
    apiKey: 'key-1',
    apiSecret: DOC_SECRET,
    now,
    fetch: fetcher as unknown as typeof fetch,
  });
}

afterEach(() => resetRateLimitStateForTests());

describe('request signing', () => {
  it('matches the Binance documentation HMAC-SHA256 vector', () => {
    expect(signPayload(DOC_QUERY, DOC_SECRET)).toBe(DOC_SIGNATURE);
  });

  it('matches the RFC 4231 HMAC-SHA256 test case 2', () => {
    expect(signPayload('what do ya want for nothing?', 'Jefe')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  it('signs the exact query string sent, timestamp last, signature appended', () => {
    const { url, init } = client(vi.fn()).buildRequest('signed', 'GET', '/api/v3/order', {
      symbol: 'LTCBTC',
      side: 'BUY',
      type: 'LIMIT',
      timeInForce: 'GTC',
      quantity: 1,
      price: 0.1,
      recvWindow: 5000,
    });
    expect(url).toBe(`https://fapi.example/api/v3/order?${DOC_QUERY}&signature=${DOC_SIGNATURE}`);
    expect(init).toEqual({ method: 'GET', headers: { 'X-MBX-APIKEY': 'key-1' } });
  });

  it('sends signed POST parameters as a form body covered by the signature', () => {
    const { url, init } = client(vi.fn()).buildRequest('signed', 'POST', '/fapi/v1/order', {
      symbol: 'LTCBTC',
      side: 'BUY',
      type: 'LIMIT',
      timeInForce: 'GTC',
      quantity: '1',
      price: '0.1',
      recvWindow: 5000,
    });
    expect(url).toBe('https://fapi.example/fapi/v1/order');
    expect(init.body).toBe(`${DOC_QUERY}&signature=${DOC_SIGNATURE}`);
    expect(init.headers).toEqual({
      'X-MBX-APIKEY': 'key-1',
      'Content-Type': 'application/x-www-form-urlencoded',
    });
  });

  it('takes a fresh server-aligned timestamp on every send', async () => {
    let now = 1_000;
    const fetcher = vi.fn(async () => reply(200, '{}'));
    const rest = client(fetcher, () => now++);
    await rest.signed('GET', '/fapi/v2/account', { recvWindow: 7000 });
    await rest.signed('GET', '/fapi/v2/account', { recvWindow: 7000 });
    const stamps = (fetcher.mock.calls as unknown as FetchCall[]).map(([url]) =>
      new URL(url).searchParams.get('timestamp'),
    );
    expect(stamps).toEqual(['1000', '1001']);
    const query = new URL((fetcher.mock.calls as unknown as FetchCall[])[0][0]).search.slice(1);
    expect(query.startsWith('recvWindow=7000&timestamp=1000&signature=')).toBe(true);
  });

  it('stamps with the ServerClock offset', async () => {
    const clock = new ServerClock({
      fetchServerTime: async () => 1_000_000 + 5_000,
      intervalMs: 0,
      localNow: () => 1_000_000,
    });
    await clock.sync();
    const fetcher = vi.fn(async () => reply(200, '{}'));
    await client(fetcher, () => clock.now()).signed('GET', '/fapi/v1/openOrders');
    const url = new URL((fetcher.mock.calls as unknown as FetchCall[])[0][0]);
    expect(url.searchParams.get('timestamp')).toBe('1005000');
  });

  it('keyed requests carry the API key but no timestamp or signature', () => {
    const { url, init } = client(vi.fn()).buildRequest('keyed', 'PUT', '/fapi/v1/listenKey', {
      listenKey: 'abc',
    });
    expect(url).toBe('https://fapi.example/fapi/v1/listenKey?listenKey=abc');
    expect(init.headers).toEqual({ 'X-MBX-APIKEY': 'key-1' });
  });

  it('public requests carry no key', () => {
    const { url, init } = client(vi.fn()).buildRequest('public', 'GET', '/fapi/v1/depth', {
      symbol: 'BTCUSDT',
      limit: 20,
    });
    expect(url).toBe('https://fapi.example/fapi/v1/depth?symbol=BTCUSDT&limit=20');
    expect(init.headers).toEqual({});
  });
});

describe('query encoding', () => {
  it('encodes in insertion order, percent-encodes and skips undefined', () => {
    expect(
      encodeParams({
        symbol: 'BTCUSDT',
        clientOrderId: 'bot sl/1+2',
        reduceOnly: true,
        quantity: '0.001',
        skipped: undefined,
        price: 0.1,
      }),
    ).toBe(
      'symbol=BTCUSDT&clientOrderId=bot%20sl%2F1%2B2&reduceOnly=true&quantity=0.001&price=0.1',
    );
  });

  it('the signature covers the encoded (not the raw) value', () => {
    const { url } = client(vi.fn()).buildRequest('signed', 'GET', '/x', { a: 'b c' });
    const query = new URL(url).search.slice(1);
    const [payload, signature] = query.split('&signature=');
    expect(payload).toBe('a=b%20c&timestamp=1499827319559');
    expect(signature).toBe(createHmac('sha256', DOC_SECRET).update(payload).digest('hex'));
  });
});

describe('JSON parsing', () => {
  it('keeps integers beyond 2^53 exact as decimal strings', () => {
    const parsed = parseBinanceJson('{"orderId":12345678901234567890,"small":42,"p":"1.5"}');
    expect(parsed).toEqual({ orderId: '12345678901234567890', small: 42, p: '1.5' });
  });

  it('returns undefined for an empty body', () => {
    expect(parseBinanceJson('')).toBeUndefined();
  });
});

describe('error mapping', () => {
  async function failWith(status: number, body: string, headers: Record<string, string> = {}) {
    const rest = client(async () => reply(status, body, headers));
    return rest.signed('POST', '/fapi/v1/order', { symbol: 'BTCUSDT' }).then(
      () => {
        throw new Error('expected rejection');
      },
      (error: unknown) => error as BinanceApiError,
    );
  }

  it('maps -1021 to a timestamp error recognised by ServerClock', async () => {
    const error = await failWith(ERRORS.timestamp.status, ERRORS.timestamp.body);
    expect(error).toBeInstanceOf(BinanceApiError);
    expect(error).toMatchObject({
      status: 400,
      code: -1021,
      kind: 'timestamp',
      path: '/fapi/v1/order',
    });
    expect(error.response.data.code).toBe(-1021);
    expect(isTimestampError(error)).toBe(true);
  });

  it('maps -2021 / -2019 / -4131 to definitive rejections with their codes', async () => {
    const trigger = await failWith(ERRORS.wouldTrigger.status, ERRORS.wouldTrigger.body);
    expect(trigger.kind).toBe('rejected');
    expect(definiteStopRejectionCode(trigger)).toBe(-2021);
    const margin = await failWith(ERRORS.marginInsufficient.status, ERRORS.marginInsufficient.body);
    expect(definiteEntryRejectionCode(margin)).toBe(-2019);
    expect(invalidationFor(margin)).toEqual(['brackets', 'leverage']);
    const percent = await failWith(ERRORS.percentPrice.status, ERRORS.percentPrice.body);
    expect(binanceErrorCode(percent)).toBe(-4131);
    expect(percent.msg).toMatch(/PERCENT_PRICE/);
    expect(percent.message).toContain('PERCENT_PRICE');
  });

  it('maps 429 / -1003 with Retry-After to a rate-limit cooldown', async () => {
    const now = Date.now();
    const error = await failWith(ERRORS.tooManyRequests.status, ERRORS.tooManyRequests.body, {
      'Retry-After': '7',
    });
    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfter).toBe('7');
    const details = parseRateLimitError(error, now);
    expect(details).toMatchObject({ status: 429, retryAfterMs: 7_000, banUntil: now + 7_000 });
  });

  it('maps 418 with "banned until" to the exact ban end', async () => {
    const error = await failWith(ERRORS.banned.status, ERRORS.banned.body);
    expect(error.kind).toBe('ip_banned');
    expect(noteRateLimitFromError(error)).toBe(1_700_000_060_000);
    expect(getRateLimitUntil()).toBe(1_700_000_060_000);
  });

  it('keeps non-JSON gateway errors without a code (unknown outcome)', async () => {
    const error = await failWith(ERRORS.gatewayHtml.status, ERRORS.gatewayHtml.body);
    expect(error.kind).toBe('server');
    expect(error.code).toBeUndefined();
    expect('code' in error).toBe(false);
    expect(definiteEntryRejectionCode(error)).toBeUndefined();
    expect(error.status).toBe(502);
  });

  it('never puts the signed query string on the error', async () => {
    const error = await failWith(400, '{"code":-1102,"msg":"Mandatory parameter missing"}');
    expect(error.message).not.toContain('signature');
    expect(error.path).toBe('/fapi/v1/order');
  });

  it('classifies by status and code', () => {
    expect(classifyBinanceError(418, -1003)).toBe('ip_banned');
    expect(classifyBinanceError(400, -1003)).toBe('rate_limited');
    expect(classifyBinanceError(401, -2015)).toBe('auth');
    expect(classifyBinanceError(400, -1022)).toBe('auth');
    expect(classifyBinanceError(503)).toBe('server');
    expect(classifyBinanceError(400, -2022)).toBe('rejected');
  });

  it('a -1021 read is re-sent once with a fresh timestamp after a clock re-sync', async () => {
    let now = 10;
    const fetcher = vi
      .fn(async () => reply(200, '[]'))
      .mockResolvedValueOnce(reply(ERRORS.timestamp.status, ERRORS.timestamp.body));
    const rest = client(fetcher, () => now++);
    const clock = { sync: vi.fn(async () => 0) };
    await expect(
      withTimestampRecovery(clock, () => rest.signed('GET', '/fapi/v1/openOrders'), true),
    ).resolves.toEqual([]);
    expect(clock.sync).toHaveBeenCalledTimes(1);
    const stamps = (fetcher.mock.calls as unknown as FetchCall[]).map(([url]) =>
      new URL(url).searchParams.get('timestamp'),
    );
    expect(stamps).toEqual(['10', '11']);
  });

  it('honours an abort signal and a timeout', async () => {
    const fetcher = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
        ),
    );
    const rest = client(fetcher);
    const controller = new AbortController();
    const pending = rest.public('GET', '/fapi/v1/time', {}, { signal: controller.signal });
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
    await expect(rest.public('GET', '/fapi/v1/time', {}, { timeoutMs: 5 })).rejects.toThrow();
  });
});
