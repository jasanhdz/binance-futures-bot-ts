import { afterEach, describe, expect, it, vi } from 'vitest';
import { notificationChannel } from '../config/schema';
import { secretsFromEnv, type Secrets } from '../config/secrets';
import { testConfig } from '../testing/testConfig';
import { TelegramNotifier, createTelegramChannels } from './ApplicationInfrastructure';
import { routedSender } from './StrategyComposition';

const ALERTS = { TELEGRAM_BOT_TOKEN: 'alerts-secret-token', TELEGRAM_CHAT_ID: '-1001' };
const REPORTS = {
  TELEGRAM_REPORTS_BOT_TOKEN: 'reports-secret-token',
  TELEGRAM_REPORTS_CHAT_ID: '-2002',
};

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
type TestLogger = ReturnType<typeof logger>;

const allLogged = (log: TestLogger) =>
  JSON.stringify([log.debug.mock.calls, log.info.mock.calls, log.warn.mock.calls]);

/** Which bot (by token) received each message, in order. */
function stubTelegram() {
  const sent: { bot: 'alerts' | 'reports'; text: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const bot = String(url).includes('reports-secret-token') ? 'reports' : 'alerts';
      sent.push({ bot, text: JSON.parse(String(init?.body)).text });
      return { ok: true, text: async () => '' };
    }),
  );
  return sent;
}

function notifierFor(
  env: Record<string, string>,
  telegram: Record<string, unknown> = {},
  log: TestLogger = logger(),
) {
  const config = testConfig({ telegram });
  const channels = createTelegramChannels(config, secretsFromEnv(env), log as never);
  return new TelegramNotifier(channels, log);
}

afterEach(() => vi.unstubAllGlobals());

describe('Telegram routing per message category', () => {
  it('alerts always go to the alerts bot; raw text to the explicit channel', async () => {
    const sent = stubTelegram();
    const notifier = notifierFor({ ...ALERTS, ...REPORTS });
    await notifier.sendAlert('TREND LIVE KILL SWITCH', 'flattened');
    await notifier.send('reports', 'summary');
    await notifier.send('alerts', 'startup');
    expect(sent.map((m) => m.bot)).toEqual(['alerts', 'reports', 'alerts']);
    expect(sent[0].text).toBe('⚠️ TREND LIVE KILL SWITCH\nflattened');
  });

  it('falls back to the alerts bot for reports when TELEGRAM_REPORTS_* are absent', async () => {
    const sent = stubTelegram();
    const notifier = notifierFor(ALERTS);
    await notifier.send('reports', 'summary');
    expect(sent.map((m) => m.bot)).toEqual(['alerts']);
  });

  it('reads the legacy booleans of a routed family', () => {
    expect(notificationChannel(true)).toBe('reports');
    expect(notificationChannel(false)).toBe('off');
  });
});

describe('portfolio summaries (trend, funding-xs, combo)', () => {
  const KEYS = ['trend_daily_summary', 'funding_daily_summary', 'combo_daily_summary'] as const;

  it('default to the reports channel for every portfolio', async () => {
    const config = testConfig();
    const sent = stubTelegram();
    const channels = createTelegramChannels(
      config,
      secretsFromEnv({ ...ALERTS, ...REPORTS }),
      logger(),
    );
    for (const key of KEYS) {
      expect(config.telegram.notifications[key]).toBe('reports');
      await routedSender(channels, config.telegram.notifications[key])!(key);
    }
    expect(sent).toEqual(KEYS.map((key) => ({ bot: 'reports', text: key })));
  });

  it('honour alerts | off and the legacy booleans per portfolio', async () => {
    const config = testConfig({
      telegram: {
        notifications: {
          trend_daily_summary: true,
          funding_daily_summary: 'alerts',
          combo_daily_summary: 'off',
        },
      },
    });
    const sent = stubTelegram();
    const channels = createTelegramChannels(
      config,
      secretsFromEnv({ ...ALERTS, ...REPORTS }),
      logger(),
    );
    const n = config.telegram.notifications;
    await routedSender(channels, n.trend_daily_summary)!('trend');
    await routedSender(channels, n.funding_daily_summary)!('funding');
    expect(routedSender(channels, n.combo_daily_summary)).toBeUndefined();
    expect(routedSender(channels, false)).toBeUndefined();
    expect(sent).toEqual([
      { bot: 'reports', text: 'trend' },
      { bot: 'alerts', text: 'funding' },
    ]);
  });

  it('fall back to the alerts bot without TELEGRAM_REPORTS_* and are dropped without Telegram', async () => {
    const config = testConfig();
    const sent = stubTelegram();
    const fallback = createTelegramChannels(config, secretsFromEnv(ALERTS), logger());
    await routedSender(fallback, config.telegram.notifications.combo_daily_summary)!('combo');
    expect(sent).toEqual([{ bot: 'alerts', text: 'combo' }]);
    const none = createTelegramChannels(config, secretsFromEnv({}), logger());
    expect(routedSender(none, 'reports')).toBeUndefined();
  });

  it('are listed in the telegram_channels startup log', () => {
    const log = logger();
    createTelegramChannels(
      testConfig({ telegram: { notifications: { combo_daily_summary: 'off' } } }),
      secretsFromEnv({ ...ALERTS, ...REPORTS }),
      log,
    );
    expect(log.info).toHaveBeenCalledWith(
      'telegram_channels',
      expect.objectContaining({
        trendDailySummary: 'reports',
        fundingDailySummary: 'reports',
        comboDailySummary: 'off',
      }),
    );
  });
});

describe('createTelegramChannels startup log', () => {
  it('logs the active mode once and never a secret value', () => {
    const dedicated = logger();
    createTelegramChannels(testConfig(), secretsFromEnv({ ...ALERTS, ...REPORTS }), dedicated);
    expect(dedicated.info).toHaveBeenCalledTimes(1);
    expect(dedicated.info).toHaveBeenCalledWith(
      'telegram_channels',
      expect.objectContaining({ enabled: true, alerts: 'configured', reports: 'dedicated' }),
    );
    expect(allLogged(dedicated)).not.toMatch(/secret-token|1001|2002/);

    const fallback = logger();
    createTelegramChannels(testConfig(), secretsFromEnv(ALERTS), fallback);
    expect(fallback.info).toHaveBeenCalledWith(
      'telegram_channels',
      expect.objectContaining({ reports: 'fallback_to_alerts' }),
    );
    expect(allLogged(fallback)).not.toMatch(/secret-token|1001/);
  });

  it('warns (instead of staying silent) when Telegram is enabled without credentials', () => {
    const log = logger();
    const secrets: Secrets = {
      ...secretsFromEnv({}),
      source: { envFile: '/missing/bot.env', envFileFound: false, explicit: true },
    };
    const channels = createTelegramChannels(testConfig(), secrets, log);
    expect(channels.isConfigured('alerts')).toBe(false);
    expect(log.warn).toHaveBeenCalledWith('env_file_not_found', expect.anything());
    expect(log.warn).toHaveBeenCalledWith(
      'telegram_channels',
      expect.objectContaining({ enabled: false, envFileFound: false }),
    );
  });

  it('warns on a half-configured reports bot', () => {
    const log = logger();
    createTelegramChannels(
      testConfig(),
      secretsFromEnv({ ...ALERTS, TELEGRAM_REPORTS_CHAT_ID: '5' }),
      log,
    );
    expect(log.warn).toHaveBeenCalledWith(
      'telegram_reports_partially_configured',
      expect.anything(),
    );
    expect(log.info).toHaveBeenCalledWith(
      'telegram_channels',
      expect.objectContaining({ reports: 'fallback_to_alerts' }),
    );
  });

  it('logs disabled by config without warning', () => {
    const log = logger();
    const channels = createTelegramChannels(
      testConfig({ telegram: { enabled: false } }),
      secretsFromEnv(ALERTS),
      log,
    );
    expect(channels.isConfigured('alerts')).toBe(false);
    expect(log.info).toHaveBeenCalledWith(
      'telegram_channels',
      expect.objectContaining({ enabled: false }),
    );
    expect(log.warn).not.toHaveBeenCalled();
  });
});
