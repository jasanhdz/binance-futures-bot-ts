import { describe, expect, it } from 'vitest';
import { formatStartupBanner, startupBannerFields } from './StartupBanner';
import { testConfig, testSecrets } from '../testing/testConfig';
import { REPO_ROOT } from '../config/secrets';

describe('startup banner', () => {
  it('summarizes environment, mode, symbols, risk, config file/hash and commit', () => {
    const config = testConfig({ bot: { environment: 'mainnet', mode: 'live' } });
    const text = formatStartupBanner(
      startupBannerFields({
        config,
        loaded: { config, path: `${REPO_ROOT}/config/bot.mainnet.yaml`, hash: 'f'.repeat(64) },
        secrets: testSecrets(),
        build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
        paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
      }),
    );
    expect(text).toContain('Environment: MAINNET');
    expect(text).toContain('Mode: LIVE - real orders enabled');
    expect(text).toContain('Symbols (2): ETHUSDT, BTCUSDT');
    expect(text).toContain('Risk: 0.50% equity per trade, max 5x, 1 open position(s)');
    expect(text).toContain('max 20 trades/day, daily loss stop 3.0%, halt after 3 net losses');
    expect(text).toContain('Config: config/bot.mainnet.yaml (sha256 ffffffffffff)');
    expect(text).toContain('Commit: aaaaaaaaaaaa');
  });
});
