import { afterEach, describe, expect, it, vi } from 'vitest';
import { notificationChannel } from '../config/schema';
import { secretsFromEnv, type Secrets } from '../config/secrets';
import { TradeNotifier } from '../notifications/TradeNotifier';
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
  return new TelegramNotifier(
    channels,
    notificationChannel(config.telegram.notifications.trades),
    log,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('Telegram routing per message category', () => {
  it('trades go to reports; alerts, errors and unprotected entries go to alerts', async () => {
    const sent = stubTelegram();
    const notifier = notifierFor({ ...ALERTS, ...REPORTS });
    const trades = new TradeNotifier({ notifier, logger: logger() as never });
    await trades.exit({
      symbol: 'BTCUSDT',
      side: 'LONG',
      emoji: '🟢',
      title: 'EXIT',
      reason: 'TP',
      entryPrice: 1,
      exitPrice: 2,
      finalRoe: 0.1,
      pnlText: '+1',
      margin: 1,
      durationHours: '1',
      peakRoe: 0.1,
      lowestRoe: 0,
      balance: 100,
    });
    await notifier.sendAlert('MANUAL POSITION UNPROTECTED', 'BTCUSDT | LONG');
    await trades.error('BTCUSDT', 'MICRO STOP RECOVERY', new Error('boom'));
    trades.entryOutcome({ decisionId: 'd1', orderState: 'OPEN', symbol: 'BTCUSDT' }, 'X');
    trades.entryOutcome({ decisionId: 'd2', symbol: 'BTCUSDT' }, 'PRE_SEND_BLOCKED');
    await vi.waitFor(() => expect(sent).toHaveLength(5));
    const route = (needle: string) => sent.find((m) => m.text.includes(needle))?.bot;
    expect(route('EXIT')).toBe('reports');
    expect(route('MANUAL POSITION UNPROTECTED')).toBe('alerts');
    expect(route('MICRO STOP RECOVERY')).toBe('alerts');
    expect(route('protección pendiente')).toBe('alerts');
    expect(route('entrada bloqueada')).toBe('reports');
  });

  it('falls back to the alerts bot for reports when TELEGRAM_REPORTS_* are absent', async () => {
    const sent = stubTelegram();
    const notifier = notifierFor(ALERTS);
    await notifier.sendMessage('trade');
    await notifier.send('reports', 'summary');
    expect(sent.map((m) => m.bot)).toEqual(['alerts', 'alerts']);
  });

  it('honours trades: alerts | off (and the legacy booleans); alerts are never silenced', async () => {
    expect(notificationChannel(true)).toBe('reports');
    expect(notificationChannel(false)).toBe('off');
    const sentAlerts = stubTelegram();
    await notifierFor(
      { ...ALERTS, ...REPORTS },
      { notifications: { trades: 'alerts' } },
    ).sendMessage('trade');
    expect(sentAlerts.map((m) => m.bot)).toEqual(['alerts']);

    const sentOff = stubTelegram();
    const off = notifierFor({ ...ALERTS, ...REPORTS }, { notifications: { trades: false } });
    await off.sendMessage('trade');
    await off.sendAlert('STOP FAILED', 'x');
    expect(sentOff.map((m) => m.bot)).toEqual(['alerts']);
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
