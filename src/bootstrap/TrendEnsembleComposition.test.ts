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
import { combineTrendRunStatus, composeTrendEnsembleShadow } from './TrendEnsembleComposition';
import { FakeBinanceExchange } from '../testing/sim/FakeBinanceExchange';
import { TREND_LIVE_MAINNET_REFUSAL } from '../config/schema';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('combineTrendRunStatus', () => {
  it('keeps BUSY distinct so the scheduler retries it shortly (T-1)', () => {
    expect(combineTrendRunStatus('UP_TO_DATE', 'BUSY')).toBe('BUSY');
    expect(combineTrendRunStatus('PROCESSED', 'BUSY')).toBe('BUSY');
    expect(combineTrendRunStatus('BUSY', undefined)).toBe('BUSY');
  });

  it('retry statuses win, then PROCESSED, then the paper status', () => {
    expect(combineTrendRunStatus('NOT_READY', 'PROCESSED')).toBe('NOT_READY');
    expect(combineTrendRunStatus('UP_TO_DATE', 'ERROR')).toBe('ERROR');
    expect(combineTrendRunStatus('NOT_READY', 'BUSY')).toBe('NOT_READY');
    expect(combineTrendRunStatus('UP_TO_DATE', 'PROCESSED')).toBe('PROCESSED');
    expect(combineTrendRunStatus('PROCESSED', 'UP_TO_DATE')).toBe('PROCESSED');
    expect(combineTrendRunStatus('UP_TO_DATE', 'HALTED')).toBe('UP_TO_DATE');
    expect(combineTrendRunStatus('UP_TO_DATE', undefined)).toBe('UP_TO_DATE');
  });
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

  describe('live (testnet only)', () => {
    const liveConfig = () =>
      testConfig({
        bot: { environment: 'testnet', mode: 'live' },
        universe: { symbols: ['SUIUSDT'] },
        strategies: { trend_ensemble: { mode: 'live' }, micro_burst: { mode: 'off' } },
      });
    const livePort = () => {
      const fake = new FakeBinanceExchange({ symbols: { BTCUSDT: { price: 50_000 } } });
      return Object.assign(Object.create(fake) as FakeBinanceExchange, {
        getKlinesRange: port.getKlinesRange.bind(port),
        getFundingRateHistory: port.getFundingRateHistory.bind(port),
      });
    };

    it('composes the live executor next to the paper book, with a monitor timer', async () => {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'trend-compose-live-'));
      dirs.push(dataDir);
      const timers: number[] = [];
      const runtime = composeTrendEnsembleShadow({
        settings: trendEnsembleSettings(liveConfig()),
        exchange: livePort(),
        dataDir,
        logger: silentTrendLogger,
        setInterval: (_callback, ms) => timers.push(ms),
        clearInterval: () => {},
      })!;
      expect(runtime.mode).toBe('live');
      runtime.start();
      expect(timers).toEqual([300_000]);
      expect(runtime.snapshot()).toMatchObject({
        mode: 'live',
        live: { environment: 'testnet', capitalUsdt: 1_000, halted: false },
      });
      await runtime.stop();
    });

    it('needs the portfolio trading port', () => {
      expect(() =>
        composeTrendEnsembleShadow({
          settings: trendEnsembleSettings(liveConfig()),
          exchange: port,
          dataDir: '/nonexistent',
          logger: silentTrendLogger,
        }),
      ).toThrow(/TREND_ENSEMBLE_LIVE_PORT_MISSING/);
    });

    it('refuses live settings that claim mainnet (third gate after schema and view)', () => {
      const settings = { ...trendEnsembleSettings(liveConfig()), environment: 'mainnet' as const };
      expect(() =>
        composeTrendEnsembleShadow({
          settings,
          exchange: livePort(),
          dataDir: '/nonexistent',
          logger: silentTrendLogger,
        }),
      ).toThrow(TREND_LIVE_MAINNET_REFUSAL);
    });
  });
});
