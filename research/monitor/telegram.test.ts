import { describe, expect, it } from 'vitest';
import { secretsFromEnv } from '../../src/config/secrets';
import { sendSummaryToTelegram } from './telegram';

const ALERTS = { TELEGRAM_BOT_TOKEN: 'alerts-secret-token', TELEGRAM_CHAT_ID: '42' };
const REPORTS = {
  TELEGRAM_REPORTS_BOT_TOKEN: 'reports-secret-token',
  TELEGRAM_REPORTS_CHAT_ID: '77',
};

describe('telegram summary', () => {
  it('skips silently (with a log line) when no channel is configured', async () => {
    const logs: string[] = [];
    const sent: string[] = [];
    const outcome = await sendSummaryToTelegram({
      text: 'hola',
      envFile: '/dev/null',
      log: (m) => logs.push(m),
      loadSecretsImpl: () => secretsFromEnv({ TELEGRAM_BOT_TOKEN: 'token-only' }),
      senderFactory: () => ({ sendAlert: (m) => Promise.resolve(void sent.push(m)) }),
    });
    expect(outcome).toBe('skipped');
    expect(sent).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^telegram: neither TELEGRAM_REPORTS_BOT_TOKEN.*skipping$/);
  });

  it('sends to the reports channel when TELEGRAM_REPORTS_* are set (one env file for both bots)', async () => {
    const logs: string[] = [];
    const sent: string[] = [];
    const outcome = await sendSummaryToTelegram({
      text: 'línea 1\nlínea 2',
      envFile: '/tmp/bot-shadow.env',
      log: (m) => logs.push(m),
      loadSecretsImpl: ({ envFile }) => {
        expect(envFile).toBe('/tmp/bot-shadow.env');
        return secretsFromEnv({ ...ALERTS, ...REPORTS });
      },
      senderFactory: (token, chat, mode) => {
        expect([token, chat, mode]).toEqual(['reports-secret-token', '77', 'dedicated']);
        return { sendAlert: (m) => Promise.resolve(void sent.push(m)) };
      },
    });
    expect(outcome).toBe('sent');
    expect(sent).toEqual(['línea 1\nlínea 2']);
    expect(logs).toEqual(['telegram: summary sent (reports channel)']);
    expect(logs.join('\n')).not.toMatch(/secret-token|42|77/);
  });

  it('falls back to the alerts bot when the reports variables are absent', async () => {
    const logs: string[] = [];
    const outcome = await sendSummaryToTelegram({
      text: 'x',
      log: (m) => logs.push(m),
      loadSecretsImpl: () => secretsFromEnv(ALERTS),
      senderFactory: (token, chat, mode) => {
        expect([token, chat, mode]).toEqual(['alerts-secret-token', '42', 'fallback_to_alerts']);
        return { sendAlert: () => Promise.resolve() };
      },
    });
    expect(outcome).toBe('sent');
    expect(logs.join('\n')).toContain('fallback to the alerts bot');
    expect(logs.join('\n')).not.toMatch(/secret-token/);
  });
});
