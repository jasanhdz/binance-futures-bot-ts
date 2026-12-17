import { describe, expect, it } from 'vitest';
import { formatStartupBanner, startupBannerFields } from './StartupBanner';
import { testConfig, testSecrets } from '../testing/testConfig';
import { REPO_ROOT } from '../config/secrets';
import { loadConfig } from '../config/loadConfig';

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
    expect(text).not.toContain('FAULT');
  });

  it('shows the extends chain and micro OFF / trend SHADOW for the committed mainnet alias', () => {
    const loaded = loadConfig({ path: `${REPO_ROOT}/config/bot.mainnet.yaml` });
    const text = formatStartupBanner(
      startupBannerFields({
        config: loaded.config,
        loaded,
        secrets: testSecrets(),
        build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
        paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
      }),
    );
    expect(text).toContain(
      `Config: config/bot.mainnet.yaml (extends config/mainnet.yaml -> config/base.yaml) (sha256 ${loaded.hash.slice(0, 12)})`,
    );
    expect(text).toContain('Strategy micro-burst: OFF (strategies.micro_burst.mode)');
    expect(text).toMatch(/Strategy trend-ensemble: SHADOW/);
  });

  it('announces active testnet fault injection loudly, first and last', () => {
    const config = testConfig({
      bot: { environment: 'testnet', mode: 'live' },
      testnet_faults: { reject_next_stops: 1, clock_skew_ms: 2000 },
    });
    const lines = formatStartupBanner(
      startupBannerFields({
        config,
        loaded: { config, path: `${REPO_ROOT}/config/bot.testnet-live.yaml`, hash: 'f'.repeat(64) },
        secrets: testSecrets(),
        build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
        paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
      }),
    ).split('\n');
    expect(lines[0]).toContain('TESTNET FAULT INJECTION ACTIVE');
    expect(lines[1]).toBe('FAULTS: clock_skew_ms=2000, reject_next_stops=1');
    expect(lines.at(-1)).toBe('⚠️ TESTNET FAULTS ACTIVE: clock_skew_ms=2000, reject_next_stops=1');
  });

  it('lists both strategies with their effective modes', () => {
    const config = testConfig({
      bot: { environment: 'mainnet', mode: 'shadow' },
      strategies: { trend_ensemble: { mode: 'shadow' } },
    });
    const text = formatStartupBanner(
      startupBannerFields({
        config,
        loaded: { config, path: `${REPO_ROOT}/config/bot.mainnet.yaml`, hash: 'f'.repeat(64) },
        secrets: testSecrets(),
        build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
        paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
      }),
    );
    expect(text).toContain('Strategy micro-burst: SHADOW (follows bot.mode)');
    expect(text).toContain(
      'Strategy trend-ensemble: SHADOW - paper portfolio 10000 USDT, no orders, frozen ens-1d-LS f6ae7b1b09934df4, 12 symbols (U12)',
    );
    const off = testConfig({
      bot: { mode: 'off' },
      strategies: { trend_ensemble: { mode: 'shadow' } },
    });
    expect(
      formatStartupBanner(
        startupBannerFields({
          config: off,
          loaded: { config: off, path: `${REPO_ROOT}/config/bot.yaml`, hash: 'f'.repeat(64) },
          secrets: testSecrets(),
          build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
          paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
        }),
      ),
    ).toContain('Strategy trend-ensemble: OFF');
  });

  it('shows trend LIVE (TESTNET) for config/testnet-trend-live.yaml', () => {
    const loaded = loadConfig({
      path: `${REPO_ROOT}/config/testnet-trend-live.yaml`,
      secrets: testSecrets(),
      secretProblems: 'warn',
    });
    const text = formatStartupBanner(
      startupBannerFields({
        config: loaded.config,
        loaded,
        secrets: testSecrets(),
        build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
        paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
      }),
    );
    expect(text).toMatch(
      /Strategy trend-ensemble: LIVE \(TESTNET\) - real orders for 2000 USDT allocated, ISOLATED 2x, kill switch at 25% drawdown, emergency stops 4 daily vols/,
    );
    expect(text).toMatch(/Strategy micro-burst: OFF/);
  });

  it('lists the three daily portfolios for config/mainnet.yaml', () => {
    const loaded = loadConfig({
      path: `${REPO_ROOT}/config/mainnet.yaml`,
      secrets: testSecrets(),
      secretProblems: 'warn',
    });
    const text = formatStartupBanner(
      startupBannerFields({
        config: loaded.config,
        loaded,
        secrets: testSecrets(),
        build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
        paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
      }),
    );
    expect(text).toMatch(/Strategy trend-ensemble: SHADOW/);
    expect(text).toContain(
      'Strategy funding-xs: SHADOW - paper portfolio 10000 USDT, no orders, frozen xs-7d-r1d b02b83a2e775d1fd, 12 symbols (U12), daily after 00:00 UTC',
    );
    expect(text).toMatch(
      /Combo trend\+funding \(H6\): SHADOW - derived paper portfolio 10000 USDT from both paper books, pre-registered combo-trend-funding-v1 [0-9a-f]{16}, from 2026-12-18/,
    );
  });

  it('shows funding-xs and the combo OFF when not configured', () => {
    const config = testConfig({});
    const text = formatStartupBanner(
      startupBannerFields({
        config,
        loaded: { config, path: `${REPO_ROOT}/config/bot.yaml`, hash: 'f'.repeat(64) },
        secrets: testSecrets(),
        build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
        paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
      }),
    );
    expect(text).toContain('Strategy funding-xs: OFF');
    expect(text).toContain('Combo trend+funding (H6): OFF');
  });
});
