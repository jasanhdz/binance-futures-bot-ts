import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { trendEnsembleSettings } from '../config/views';
import { testConfig } from '../testing/testConfig';
import {
  FakeTrendPort,
  silentTrendLogger,
  syntheticTrendMarket,
} from '../testing/trendEnsembleFixtures';
import { composeTrendEnsembleShadow } from './TrendEnsembleComposition';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('composeTrendEnsembleShadow', () => {
  const port = new FakeTrendPort(syntheticTrendMarket({ symbols: [], fromMs: 0, days: 0 }));

  it('is not composed when the strategy or bot.mode is off', () => {
    for (const config of [
      testConfig({ strategies: { trend_ensemble: { mode: 'off' } } }),
      testConfig({ bot: { mode: 'off' }, strategies: { trend_ensemble: { mode: 'shadow' } } }),
    ])
      expect(
        composeTrendEnsembleShadow({
          settings: trendEnsembleSettings(config),
          exchange: port,
          dataDir: '/nonexistent',
          logger: silentTrendLogger,
        }),
      ).toBeUndefined();
  });

  it('needs the public history port of the exchange', () => {
    const config = testConfig({ strategies: { trend_ensemble: { mode: 'shadow' } } });
    expect(() =>
      composeTrendEnsembleShadow({
        settings: trendEnsembleSettings(config),
        exchange: { getServerTime: async () => 0 },
        dataDir: '/nonexistent',
        logger: silentTrendLogger,
      }),
    ).toThrow(/TREND_ENSEMBLE_EXCHANGE_PORT_MISSING/);
  });

  it('composes a startable runtime under <data_dir>/trend-ensemble', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'trend-compose-'));
    dirs.push(dataDir);
    const config = testConfig({ strategies: { trend_ensemble: { mode: 'shadow' } } });
    const runtime = composeTrendEnsembleShadow({
      settings: trendEnsembleSettings(config),
      exchange: port,
      dataDir,
      logger: silentTrendLogger,
    })!;
    expect(runtime.name).toBe('trend_ensemble');
    expect(runtime.snapshot()).toMatchObject({
      strategy: 'TREND_ENSEMBLE',
      mode: 'shadow',
      definitionHash: 'f6ae7b1b09934df4',
      scheduler: { job: 'trend_ensemble' },
    });
    await runtime.stop();
  });
});
