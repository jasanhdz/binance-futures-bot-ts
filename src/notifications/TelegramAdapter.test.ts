import { afterEach, describe, expect, it, vi } from 'vitest';
import { TelegramService } from './TelegramAdapter';

const logger = { warn: vi.fn() };
const client = () => new TelegramService({ botToken: 'alert-token', chatId: 'chat-id' }, logger);

describe('TelegramService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('retries failed alert delivery without exposing the failure to callers after recovery', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 500, text: async () => 'failed' });
    vi.stubGlobal('fetch', fetchMock);

    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'failed' });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' });

    await expect(client().sendAlert('startup')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('times out and validates the plain-text fallback response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => "Bad Request: can't parse entities",
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().sendAlert('**startup**')).rejects.toThrow('Telegram HTTP 400');
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('keeps the timeout active while reading a pending error body', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, options: RequestInit) =>
      Promise.resolve({
        ok: false,
        status: 500,
        text: () =>
          new Promise<string>((_resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      } as Response),
    );
    vi.stubGlobal('fetch', fetchMock);

    const sending = client()
      .sendAlert('startup')
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(sending).resolves.toMatchObject({ message: 'aborted' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it('skips sending when the token or chat id is missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const unconfigured = new TelegramService({ botToken: '', chatId: 'chat-id' }, logger);
    expect(unconfigured.isConfigured).toBe(false);
    await expect(unconfigured.sendAlert('startup')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith('telegram_send_skipped_not_configured', {});
  });

  it('reports transport failures at warn (never error, which would loop back to Telegram)', async () => {
    const warn = vi.fn();
    const error = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const service = new TelegramService({ botToken: 'alert-token', chatId: 'chat-id' }, {
      warn,
      error,
    } as never);
    await expect(service.sendSystemLog('boom')).rejects.toThrow('offline');
    expect(warn).toHaveBeenCalledWith('telegram_send_failed', { error: 'Error: offline' });
    expect(error).not.toHaveBeenCalled();
  });
});
