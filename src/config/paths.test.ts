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
    const config = BotConfigSchema.parse({});
    expect(config.runtime.data_dir).toBe('data');
    expect(config.logging.dir).toBe('logs');
  });

  it('defines safe defaults for the execution knobs', () => {
    const config = BotConfigSchema.parse({});
    expect(config.execution).toEqual({
      recv_window_ms: 20_000,
      clock_sync_interval_ms: 60_000,
      metadata_cache_ttl_ms: 21_600_000,
      shadow_paper_equity_usdt: 1_000,
    });
  });
});
