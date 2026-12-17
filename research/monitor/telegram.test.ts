import { describe, expect, it } from 'vitest';
import { secretsFromEnv } from '../../src/config/secrets';
import { sendSummaryToTelegram } from './telegram';

describe('telegram summary', () => {
  it('skips silently (with a log line) when the secrets are missing', async () => {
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
    expect(logs).toEqual(['telegram: TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID not set, skipping']);
  });

  it('sends when both secrets are set and never logs their values', async () => {
    const logs: string[] = [];
    const sent: string[] = [];
    const outcome = await sendSummaryToTelegram({
      text: 'línea 1\nlínea 2',
      log: (m) => logs.push(m),
      loadSecretsImpl: () =>
        secretsFromEnv({ TELEGRAM_BOT_TOKEN: 'secret-token', TELEGRAM_CHAT_ID: '42' }),
      senderFactory: (token, chat) => {
        expect([token, chat]).toEqual(['secret-token', '42']);
        return { sendAlert: (m) => Promise.resolve(void sent.push(m)) };
      },
    });
    expect(outcome).toBe('sent');
    expect(sent).toEqual(['línea 1\nlínea 2']);
    expect(logs.join('\n')).not.toMatch(/secret-token|42/);
  });
});
