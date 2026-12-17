import { afterEach, describe, expect, it, vi } from 'vitest';
import { secretsFromEnv } from '../../src/config/secrets';
import { sendSummaryToTelegram } from './telegram';

const ALERTS = { TELEGRAM_BOT_TOKEN: 'alerts-secret-token', TELEGRAM_CHAT_ID: '42' };
const REPORTS = {
  TELEGRAM_REPORTS_BOT_TOKEN: 'reports-secret-token',
  TELEGRAM_REPORTS_CHAT_ID: '77',
};

const okFetch = () =>
  vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, text: async () => '' }));

const deliveries = (fetchMock: ReturnType<typeof okFetch>) =>
  fetchMock.mock.calls.map(([url, init]) => ({
    token: String(url).match(/bot([^/]+)\/sendMessage/)?.[1],
    chatId: JSON.parse(String(init?.body)).chat_id,
  }));

afterEach(() => vi.unstubAllGlobals());

describe('telegram summary (reports channel via TelegramChannels)', () => {
  it('skips silently (with a log line) when no channel is configured', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const logs: string[] = [];
    const outcome = await sendSummaryToTelegram({
      text: 'hola',
      envFile: '/dev/null',
      log: (m) => logs.push(m),
      loadSecretsImpl: () => secretsFromEnv({ TELEGRAM_BOT_TOKEN: 'token-only' }),
    });
    expect(outcome).toBe('skipped');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^telegram: neither TELEGRAM_REPORTS_BOT_TOKEN.*skipping$/);
  });

  it('sends to the reports bot when TELEGRAM_REPORTS_* are set (one env file for both bots)', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const logs: string[] = [];
    const outcome = await sendSummaryToTelegram({
      text: 'línea 1\nlínea 2',
      envFile: '/tmp/bot-shadow.env',
      log: (m) => logs.push(m),
      loadSecretsImpl: ({ envFile }) => {
        expect(envFile).toBe('/tmp/bot-shadow.env');
        return secretsFromEnv({ ...ALERTS, ...REPORTS });
      },
    });
    expect(outcome).toBe('sent');
    expect(deliveries(fetchMock)).toEqual([{ token: 'reports-secret-token', chatId: '77' }]);
    expect(logs).toEqual(['telegram: summary sent (reports channel)']);
    expect(logs.join('\n')).not.toMatch(/secret-token|42|77/);
  });

  it('falls back to the alerts bot when the reports variables are absent', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const logs: string[] = [];
    const outcome = await sendSummaryToTelegram({
      text: 'x',
      log: (m) => logs.push(m),
      loadSecretsImpl: () => secretsFromEnv(ALERTS),
    });
    expect(outcome).toBe('sent');
    expect(deliveries(fetchMock)).toEqual([{ token: 'alerts-secret-token', chatId: '42' }]);
    expect(logs.join('\n')).toContain('fallback to the alerts bot');
    expect(logs.join('\n')).not.toMatch(/secret-token/);
  });
});
