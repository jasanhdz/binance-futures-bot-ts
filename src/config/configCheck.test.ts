import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runConfigCheck } from './configCheck';
import { REPO_ROOT } from './secrets';

const testnetLive = path.join(REPO_ROOT, 'config/testnet-trend-live.yaml');

describe('config:check', () => {
  it('validates the testnet live config offline and warns about missing keys', () => {
    const text = runConfigCheck(['--env-file', '/dev/null', '--config', testnetLive]);
    expect(text).toMatch(/no Binance testnet API key\/secret is set .* will refuse to start/);
    expect(text).not.toMatch(/FAULT INJECTION/);
    expect(text.trimEnd().endsWith('# OK')).toBe(true);
  });

  it('shows both Telegram channels (presence only) and warns about a missing --env-file', () => {
    const text = runConfigCheck([
      '--env-file',
      '/nonexistent/bot-shadow.env',
      '--config',
      path.join(REPO_ROOT, 'config/mainnet.yaml'),
    ]);
    expect(text).toContain('#   TELEGRAM_BOT_TOKEN: missing');
    expect(text).toContain(
      '#   TELEGRAM_REPORTS_BOT_TOKEN: missing (reports go to the alerts channel)',
    );
    expect(text).toContain(
      '#   TELEGRAM_REPORTS_CHAT_ID: missing (reports go to the alerts channel)',
    );
    expect(text).toContain('--env-file /nonexistent/bot-shadow.env does not exist');
    expect(text).toMatch(/trend_daily_summary: reports/);
    expect(text).not.toMatch(/trades:/);
  });

  it('lists the merged files, base first, and prints the merged effective config', () => {
    const text = runConfigCheck([
      '--env-file',
      '/dev/null',
      '--config',
      path.join(REPO_ROOT, 'config/bot.mainnet.yaml'),
    ]);
    expect(text).toContain(
      [
        '# merged files (base first, later files override):',
        '#   - config/base.yaml',
        '#   - config/mainnet.yaml',
        '#   - config/bot.mainnet.yaml',
      ].join('\n'),
    );
    expect(text).toMatch(/environment: mainnet/);
    expect(text).toMatch(/combo_trend_funding:\n\s+mode: shadow/);
    expect(text).not.toMatch(/micro_burst|universe/);
    expect(text).not.toMatch(/^extends:/m);
  });

  it('checks every committed config file', () => {
    for (const name of [
      'testnet.yaml',
      'mainnet.yaml',
      'testnet-trend-live.yaml',
      'bot.yaml',
      'bot.mainnet.yaml',
    ])
      expect(
        runConfigCheck([
          '--env-file',
          '/dev/null',
          '--config',
          path.join(REPO_ROOT, 'config', name),
        ]).trimEnd(),
      ).toMatch(/# OK$/);
  });
});
