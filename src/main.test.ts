import { describe, expect, it, vi } from 'vitest';
import { cleanupFailedStartup } from './main';

describe('startup failure cleanup', () => {
  it('stops commands, service and diagnostics without leaving a live shell', async () => {
    const order: string[] = [];

    await cleanupFailedStartup({
      commands: { stop: () => order.push('commands') },
      service: {
        stop: vi.fn(async () => {
          order.push('service');
        }),
      },
      diagnostics: {
        stop: vi.fn(async () => {
          order.push('diagnostics');
        }),
      },
      logger: { warn: vi.fn(), error: vi.fn() },
    });

    expect(order).toEqual(['commands', 'service', 'diagnostics']);
  });

  it('does not hide cleanup failures', async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };

    await cleanupFailedStartup({
      service: {
        stop: vi.fn(async () => {
          throw new Error('service cleanup');
        }),
      },
      diagnostics: {
        stop: vi.fn(async () => {
          throw new Error('diagnostics cleanup');
        }),
      },
      logger,
    });

    expect(logger.error).toHaveBeenCalledWith(
      'startup_cleanup_failed',
      expect.objectContaining({ error: 'Error: service cleanup' }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'startup_diagnostics_cleanup_failed',
      expect.objectContaining({ error: 'Error: diagnostics cleanup' }),
    );
  });
});

describe('offline startup check', () => {
  it('composes the whole runtime from config without network access', async () => {
    const { runStartupCheck } = await import('./bootstrap/StartupCheck');
    const { testConfig, testSecrets } = await import('./testing/testConfig');
    const config = testConfig({
      bot: { environment: 'testnet', mode: 'live' },
      strategies: {
        trend_ensemble: { mode: 'live' },
        funding_xs: { mode: 'shadow' },
        combo_trend_funding: { mode: 'shadow' },
      },
    });
    const text = runStartupCheck({
      config,
      loaded: { config, path: '/tmp/bot.yaml', hash: 'f'.repeat(64) },
      secrets: testSecrets(),
      build: { commit: 'a'.repeat(40), dirty: false, label: 'aaaaaaaaaaaa' },
      paths: { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' },
    });
    expect(text).toContain(
      'Portfolio strategies composed: trend_ensemble (live), funding_xs (shadow), combo_trend_funding (shadow)',
    );
    expect(text).toContain('Strategy trend-ensemble: LIVE (TESTNET)');
    expect(text).toContain('OK: runtime composed offline');
  });
});
