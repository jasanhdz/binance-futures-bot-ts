import { describe, expect, it } from 'vitest';
import { defaultRuntimePaths, runtimePaths } from './paths';
import { BotConfigSchema } from './schema';

describe('runtime paths', () => {
  it('resolves runtime.data_dir and logging.dir against the working directory', () => {
    expect(
      runtimePaths(
        { runtime: { data_dir: 'state' }, logging: { dir: '/var/log/bot' } },
        '/srv/bot',
      ),
    ).toEqual({ dataDir: '/srv/bot/state', logsDir: '/var/log/bot' });
  });

  it('defaults to data/ and logs/ under the working directory', () => {
    expect(defaultRuntimePaths('/srv/bot')).toEqual({
      dataDir: '/srv/bot/data',
      logsDir: '/srv/bot/logs',
    });
    const config = BotConfigSchema.parse({ universe: { symbols: ['BTCUSDT'] } });
    expect(config.runtime.data_dir).toBe('data');
    expect(config.logging.dir).toBe('logs');
  });

  it('defines safe defaults for the Phase 4 execution knobs', () => {
    const config = BotConfigSchema.parse({ universe: { symbols: ['BTCUSDT'] } });
    expect(config.execution).toMatchObject({
      clock_sync_interval_ms: 60_000,
      metadata_cache_ttl_ms: 21_600_000,
      unprotected_check_interval_ms: 500,
      max_unprotected_ms: 3_000,
    });
    expect(config.market_data).toMatchObject({
      reconnect_base_delay_ms: 500,
      reconnect_max_delay_ms: 30_000,
      proactive_reconnect_ms: 82_800_000,
    });
    expect(config.user_data_stream.keepalive_interval_ms).toBe(1_800_000);
    expect(() =>
      BotConfigSchema.parse({
        universe: { symbols: ['BTCUSDT'] },
        execution: { unprotected_check_interval_ms: 5_000, max_unprotected_ms: 3_000 },
      }),
    ).toThrow(/unprotected_check_interval_ms/);
  });
});
