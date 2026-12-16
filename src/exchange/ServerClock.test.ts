import { describe, expect, it, vi } from 'vitest';
import { ServerClock, isTimestampError, withTimestampRecovery } from './ServerClock';
import { withSignedRequestPolicy } from './SignedClient';

const timestampError = () =>
  Object.assign(new Error('Timestamp for this request is outside of the recvWindow.'), {
    code: -1021,
  });

describe('ServerClock', () => {
  it('measures the offset from the round-trip midpoint and stamps now() with it', async () => {
    let local = 1_000_000;
    const clock = new ServerClock({
      intervalMs: 0,
      localNow: () => local,
      fetchServerTime: async () => {
        local += 100; // 100 ms round trip
        return 1_002_050; // server is 2 s ahead of the local midpoint (1_000_050)
      },
    });
    expect(clock.now()).toBe(1_000_000); // before sync: local time
    await clock.sync();
    expect(clock.offsetMs).toBe(2_000);
    expect(clock.health()).toMatchObject({ lastRoundTripMs: 100, syncs: 1 });
    local = 2_000_000;
    expect(clock.now()).toBe(2_002_000);
  });

  it('handles a local clock that runs ahead of the server', async () => {
    const clock = new ServerClock({
      intervalMs: 0,
      localNow: () => 5_000,
      fetchServerTime: async () => 3_500,
    });
    await clock.sync();
    expect(clock.offsetMs).toBe(-1_500);
    expect(clock.now()).toBe(3_500);
  });

  it('coalesces concurrent syncs and keeps the last offset when a sync fails', async () => {
    let calls = 0;
    let fail = false;
    const clock = new ServerClock({
      intervalMs: 0,
      localNow: () => 0,
      fetchServerTime: async () => {
        calls++;
        if (fail) throw new Error('network');
        return 250;
      },
    });
    await Promise.all([clock.sync(), clock.sync(), clock.sync()]);
    expect(calls).toBe(1);
    fail = true;
    await expect(clock.sync()).rejects.toThrow('network');
    expect(clock.offsetMs).toBe(250);
    expect(clock.health().failures).toBe(1);
  });

  it('re-syncs periodically with the configured interval', async () => {
    const schedule = vi.fn((_fn: () => void, _ms: number) => ({ unref: vi.fn() }));
    let server = 100;
    const clock = new ServerClock({
      intervalMs: 60_000,
      localNow: () => 0,
      fetchServerTime: async () => server,
      setInterval: schedule,
      clearInterval: vi.fn(),
    });
    await clock.start();
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 60_000);
    server = 900;
    schedule.mock.calls[0][0]();
    await vi.waitFor(() => expect(clock.offsetMs).toBe(900));
    clock.stop();
  });
});

describe('-1021 recovery', () => {
  it('recognises Binance timestamp errors', () => {
    expect(isTimestampError(timestampError())).toBe(true);
    expect(isTimestampError({ response: { data: { code: -1021 } } })).toBe(true);
    expect(isTimestampError(new Error('x: 400 {"code":-1021,"msg":"Timestamp ahead"}'))).toBe(true);
    expect(isTimestampError(Object.assign(new Error('x'), { code: -2021 }))).toBe(false);
  });

  it('re-syncs once and retries a read with a fresh timestamp', async () => {
    const clock = { sync: vi.fn(async () => 0) };
    const task = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(timestampError())
      .mockResolvedValueOnce('ok');
    await expect(withTimestampRecovery(clock, task, true)).resolves.toBe('ok');
    expect(clock.sync).toHaveBeenCalledTimes(1);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('re-syncs but never resends an order', async () => {
    const clock = { sync: vi.fn(async () => 0) };
    const task = vi.fn<() => Promise<string>>().mockRejectedValue(timestampError());
    await expect(withTimestampRecovery(clock, task, false)).rejects.toMatchObject({ code: -1021 });
    expect(clock.sync).toHaveBeenCalledTimes(1);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('does not retry other errors', async () => {
    const clock = { sync: vi.fn(async () => 0) };
    const task = vi.fn<() => Promise<string>>().mockRejectedValue(new Error('boom'));
    await expect(withTimestampRecovery(clock, task, true)).rejects.toThrow('boom');
    expect(clock.sync).not.toHaveBeenCalled();
  });
});

describe('signed client policy', () => {
  it('adds recvWindow to every signed call and leaves public calls untouched', async () => {
    const client = {
      futuresAccountInfo: vi.fn(async (_payload?: unknown) => ({})),
      futuresTime: vi.fn(async (_payload?: unknown) => ({ serverTime: 1 })),
    };
    const wrapped = withSignedRequestPolicy(client, {
      recvWindowMs: 7_000,
      clock: () => undefined,
    });
    await wrapped.futuresAccountInfo();
    await wrapped.futuresTime();
    expect(client.futuresAccountInfo).toHaveBeenCalledWith({ recvWindow: 7_000 });
    expect(client.futuresTime).toHaveBeenCalledWith();
  });

  it('retries signed reads after -1021 but not order placement', async () => {
    const clock = { sync: vi.fn(async () => 0) };
    const client = {
      futuresPositionRisk: vi
        .fn(async (_payload?: unknown) => [] as unknown[])
        .mockRejectedValueOnce(timestampError()),
      futuresOrder: vi.fn(async (_payload?: unknown) => ({})).mockRejectedValue(timestampError()),
    };
    const wrapped = withSignedRequestPolicy(client, { recvWindowMs: 5_000, clock: () => clock });
    await expect(wrapped.futuresPositionRisk({ symbol: 'BTCUSDT' })).resolves.toEqual([]);
    expect(client.futuresPositionRisk).toHaveBeenCalledTimes(2);
    await expect(wrapped.futuresOrder({ symbol: 'BTCUSDT' })).rejects.toMatchObject({
      code: -1021,
    });
    expect(client.futuresOrder).toHaveBeenCalledTimes(1);
    expect(clock.sync).toHaveBeenCalledTimes(2);
  });
});
