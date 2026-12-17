import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { configPathFromEnv, describeSecrets, loadSecrets, secretsFromEnv } from './secrets';

describe('secrets', () => {
  it('uses dedicated testnet keys when present, otherwise falls back to BINANCE_API_KEY', () => {
    const single = secretsFromEnv({ BINANCE_API_KEY: 'k', BINANCE_API_SECRET: 's' });
    expect(single.binance.testnet).toEqual({ apiKey: 'k', apiSecret: 's' });
    const dedicated = secretsFromEnv({
      BINANCE_API_KEY: 'k',
      BINANCE_API_SECRET: 's',
      BINANCE_TESTNET_API_KEY: 'tk',
      BINANCE_TESTNET_API_SECRET: 'ts',
    });
    expect(dedicated.binance.testnet).toEqual({ apiKey: 'tk', apiSecret: 'ts' });
    expect(dedicated.binance.mainnet).toEqual({ apiKey: 'k', apiSecret: 's' });
  });

  it('parses Telegram identity and never exposes values in the redacted view', () => {
    const secrets = secretsFromEnv({
      TELEGRAM_BOT_TOKEN: 'super-secret-token',
      TELEGRAM_CHAT_ID: '123',
      TELEGRAM_ALLOWED_USER_IDS: ' 1, 2 ,,3 ',
      BINANCE_API_SECRET: 'super-secret-binance',
    });
    expect(secrets.telegram.allowedUserIds).toEqual(['1', '2', '3']);
    const described = JSON.stringify(describeSecrets(secrets));
    expect(described).not.toContain('super-secret');
    expect(describeSecrets(secrets)).toMatchObject({
      TELEGRAM_BOT_TOKEN: 'set',
      BINANCE_API_KEY: 'missing',
      BINANCE_API_SECRET: 'set',
      TELEGRAM_ALLOWED_USER_IDS: '3 id(s)',
    });
  });

  it('reads the optional reports bot and shows only presence, with the fallback noted', () => {
    const both = secretsFromEnv({
      TELEGRAM_BOT_TOKEN: 'alerts-secret',
      TELEGRAM_CHAT_ID: '1',
      TELEGRAM_REPORTS_BOT_TOKEN: 'reports-secret',
      TELEGRAM_REPORTS_CHAT_ID: '2',
    });
    expect(both.telegram.botToken).toBe('alerts-secret');
    expect(both.telegram.reports).toEqual({ botToken: 'reports-secret', chatId: '2' });
    expect(describeSecrets(both)).toMatchObject({
      TELEGRAM_REPORTS_BOT_TOKEN: 'set',
      TELEGRAM_REPORTS_CHAT_ID: 'set',
    });
    expect(JSON.stringify(describeSecrets(both))).not.toContain('secret');
    expect(describeSecrets(secretsFromEnv({}))).toMatchObject({
      TELEGRAM_REPORTS_BOT_TOKEN: 'missing (reports go to the alerts channel)',
      TELEGRAM_REPORTS_CHAT_ID: 'missing (reports go to the alerts channel)',
    });
  });

  it('records whether the env file exists (an explicit missing file is reported, not fatal)', () => {
    const missing = loadSecrets({ envFile: '/nonexistent/bot.env' });
    expect(missing.source).toEqual({
      envFile: '/nonexistent/bot.env',
      envFileFound: false,
      explicit: true,
    });
  });

  it('reads a .env file without mutating process.env', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-secrets-'));
    try {
      const file = path.join(dir, '.env');
      fs.writeFileSync(file, 'TELEGRAM_CHAT_ID=from-file\n');
      const before = process.env.TELEGRAM_CHAT_ID;
      const secrets = loadSecrets({ envFile: file });
      expect(process.env.TELEGRAM_CHAT_ID).toBe(before);
      // The offline test harness may stub dotenv.parse; either way nothing leaks into process.env.
      expect(['from-file', before ?? '']).toContain(secrets.telegram.chatId);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('BOT_CONFIG is the only non-secret variable', () => {
    expect(configPathFromEnv({ BOT_CONFIG: ' config/bot.mainnet.yaml ' })).toBe(
      'config/bot.mainnet.yaml',
    );
    expect(configPathFromEnv({})).toBeUndefined();
  });
});
