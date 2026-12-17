import { afterEach, describe, expect, it, vi } from 'vitest';
import { secretsFromEnv } from '../config/secrets';
import { TelegramChannels, resolveTelegramChannels } from './TelegramChannels';

const ALERTS = { TELEGRAM_BOT_TOKEN: 'alerts-secret-token', TELEGRAM_CHAT_ID: '1001' };
const REPORTS = {
  TELEGRAM_REPORTS_BOT_TOKEN: 'reports-secret-token',
  TELEGRAM_REPORTS_CHAT_ID: '2002',
};

const okFetch = () =>
  vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, text: async () => '' }));

/** Bot token and chat id of each fetch call (the URL carries the token). */
const deliveries = (fetchMock: ReturnType<typeof okFetch>) =>
  fetchMock.mock.calls.map(([url, init]) => ({
    token: String(url).match(/bot([^/]+)\/sendMessage/)?.[1],
    chatId: JSON.parse(String(init?.body)).chat_id,
  }));

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });

afterEach(() => vi.unstubAllGlobals());

describe('resolveTelegramChannels', () => {
  it('uses the dedicated reports bot when both reports variables are set', () => {
    const resolved = resolveTelegramChannels(secretsFromEnv({ ...ALERTS, ...REPORTS }).telegram);
    expect(resolved.reportsMode).toBe('dedicated');
    expect(resolved.alerts).toEqual({ botToken: 'alerts-secret-token', chatId: '1001' });
    expect(resolved.reports).toEqual({ botToken: 'reports-secret-token', chatId: '2002' });
  });

  it('falls back to the alerts bot when the reports variables are absent', () => {
    const resolved = resolveTelegramChannels(secretsFromEnv(ALERTS).telegram);
    expect(resolved.reportsMode).toBe('fallback_to_alerts');
    expect(resolved.reports).toEqual(resolved.alerts);
    expect(resolved.reportsPartiallyConfigured).toBe(false);
  });

  it('ignores a half-configured reports bot (fallback, flagged)', () => {
    const resolved = resolveTelegramChannels(
      secretsFromEnv({ ...ALERTS, TELEGRAM_REPORTS_BOT_TOKEN: 'x' }).telegram,
    );
    expect(resolved.reportsMode).toBe('fallback_to_alerts');
    expect(resolved.reportsPartiallyConfigured).toBe(true);
  });

  it('a reports bot works even without the alerts bot (CLIs that only send reports)', () => {
    const resolved = resolveTelegramChannels(secretsFromEnv(REPORTS).telegram);
    expect(resolved.alerts).toBeNull();
    expect(resolved.reportsMode).toBe('dedicated');
  });

  it('is disabled with no credentials', () => {
    const resolved = resolveTelegramChannels(secretsFromEnv({}).telegram);
    expect(resolved).toMatchObject({ alerts: null, reports: null, reportsMode: 'disabled' });
  });
});

describe('TelegramChannels', () => {
  it('routes each channel to its own bot and chat', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const channels = TelegramChannels.fromSecrets(
      secretsFromEnv({ ...ALERTS, ...REPORTS }).telegram,
      logger(),
    );
    await channels.send('alerts', 'a');
    await channels.send('reports', 'r');
    expect(deliveries(fetchMock)).toEqual([
      { token: 'alerts-secret-token', chatId: '1001' },
      { token: 'reports-secret-token', chatId: '2002' },
    ]);
  });

  it('sends reports through the alerts bot when the reports variables are absent', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const channels = TelegramChannels.fromSecrets(secretsFromEnv(ALERTS).telegram, logger());
    expect(channels.reportsMode).toBe('fallback_to_alerts');
    await channels.send('reports', 'r');
    expect(deliveries(fetchMock)).toEqual([{ token: 'alerts-secret-token', chatId: '1001' }]);
  });

  it('logs telegram_sent at debug with the channel only (no content, no secret)', async () => {
    vi.stubGlobal('fetch', okFetch());
    const log = logger();
    const channels = TelegramChannels.fromSecrets(
      secretsFromEnv({ ...ALERTS, ...REPORTS }).telegram,
      log,
    );
    await channels.send('reports', 'balance 1234.56 USDT');
    expect(log.debug).toHaveBeenCalledWith('telegram_sent', { channel: 'reports' });
    expect(JSON.stringify(log.debug.mock.calls)).not.toMatch(/1234|secret-token|2002|1001/);
  });

  it('never logs the token, even when the transport error echoes the URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        throw new Error(`connect failed for ${url}`);
      }),
    );
    const log = logger();
    const channels = TelegramChannels.fromSecrets(secretsFromEnv(ALERTS).telegram, log);
    await expect(channels.send('alerts', 'x')).rejects.toThrow();
    expect(log.warn).toHaveBeenCalledWith(
      'telegram_send_failed',
      expect.objectContaining({ channel: 'alerts' }),
    );
    const everything = JSON.stringify([
      log.debug.mock.calls,
      log.info.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
    ]);
    expect(everything).not.toContain('alerts-secret-token');
    expect(everything).toContain('<redacted>');
  });

  it('is a no-op when disabled', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const channels = TelegramChannels.disabled();
    await channels.send('alerts', 'x');
    await channels.send('reports', 'x');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(channels.isConfigured('alerts')).toBe(false);
  });
});
