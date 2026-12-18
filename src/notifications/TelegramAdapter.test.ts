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

describe('TelegramService.sendHtmlToChat (command replies)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const bodies = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

  it('sends HTML to the given chat', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    await client().sendHtmlToChat('42', '<b>a &amp; b</b>');
    expect(bodies(fetchMock)).toEqual([
      { chat_id: '42', text: '<b>a &amp; b</b>', parse_mode: 'HTML' },
    ]);
  });

  it('falls back to plain text when Telegram cannot parse the entities', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => "Bad Request: can't parse entities",
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    await client().sendHtmlToChat('42', '<b>x &lt;y&gt; &quot;z&quot;</b>');
    expect(bodies(fetchMock)[1]).toEqual({ chat_id: '42', text: 'x <y> "z"' });
  });

  it('sends an over-long reply as truncated plain text and never throws', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline alert-token'));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.fn();
    const service = new TelegramService({ botToken: 'alert-token', chatId: 'c' }, { warn });
    await expect(
      service.sendHtmlToChat('42', `<b>${'x'.repeat(5000)}</b>`),
    ).resolves.toBeUndefined();
    const sent = bodies(fetchMock)[0];
    expect(sent.parse_mode).toBeUndefined();
    expect(sent.text.length).toBeLessThanOrEqual(3900);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('alert-token');
  });
});
