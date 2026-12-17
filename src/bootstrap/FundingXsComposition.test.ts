import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { comboTrendFundingSettings, fundingXsSettings } from '../config/views';
import { evaluateAlertConditions } from '../observability/AlertMonitor';
import { evaluateReadiness, portfoliosFromDiagnostics } from '../observability/HealthChecks';
import { testConfig } from '../testing/testConfig';
import {
  FakeTrendPort,
  silentTrendLogger,
  syntheticTrendMarket,
} from '../testing/trendEnsembleFixtures';
import { composeComboTrendFunding } from './ComboTrendFundingComposition';
import { composeFundingXsShadow } from './FundingXsComposition';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'funding-compose-'));
  dirs.push(dir);
  return dir;
};
const shadowBoth = {
  trend_ensemble: { mode: 'shadow' },
  funding_xs: { mode: 'shadow' },
  combo_trend_funding: { mode: 'shadow' },
} as const;

describe('composeFundingXsShadow', () => {
  const port = new FakeTrendPort(syntheticTrendMarket({ symbols: [], fromMs: 0, days: 0 }));

  it('is not composed when the strategy or bot.mode is off', () => {
    for (const config of [
      testConfig({}),
      testConfig({ bot: { mode: 'off' }, strategies: { funding_xs: { mode: 'shadow' } } }),
    ])
      expect(
        composeFundingXsShadow({
          settings: fundingXsSettings(config),
          exchange: port,
          dataDir: '/nonexistent',
          logger: silentTrendLogger,
        }),
      ).toBeUndefined();
  });

  it('needs the public history port of the exchange', () => {
    const config = testConfig({ strategies: { funding_xs: { mode: 'shadow' } } });
    expect(() =>
      composeFundingXsShadow({
        settings: fundingXsSettings(config),
        exchange: { getServerTime: async () => 0 },
        dataDir: '/nonexistent',
        logger: silentTrendLogger,
      }),
    ).toThrow(/FUNDING_XS_EXCHANGE_PORT_MISSING/);
  });

  it('composes a shadow runtime under <data_dir>/funding-xs', async () => {
    const config = testConfig({ strategies: { funding_xs: { mode: 'shadow' } } });
    const runtime = composeFundingXsShadow({
      settings: fundingXsSettings(config),
      exchange: port,
      dataDir: tempDir(),
      logger: silentTrendLogger,
    })!;
    expect(runtime).toMatchObject({ name: 'funding_xs', mode: 'shadow' });
    expect(runtime.snapshot()).toMatchObject({
      strategy: 'FUNDING_XS',
      mode: 'shadow',
      candidateId: 'xs-7d-r1d',
      definitionHash: 'b02b83a2e775d1fd',
      disabledReason: null,
      scheduler: { job: 'funding_xs' },
    });
    await runtime.stop();
  });
});

describe('composeComboTrendFunding', () => {
  it('is composed only when the combo and both sleeves run', () => {
    const off = testConfig({});
    expect(
      composeComboTrendFunding({
        settings: comboTrendFundingSettings(off),
        sleeveDelaysMs: [120_000, 120_000],
        dataDir: '/nonexistent',
        logger: silentTrendLogger,
      }),
    ).toBeUndefined();
    const on = testConfig({ strategies: shadowBoth });
    const runtime = composeComboTrendFunding({
      settings: comboTrendFundingSettings(on),
      sleeveDelaysMs: [120_000, 300_000],
      dataDir: tempDir(),
      logger: silentTrendLogger,
    })!;
    expect(runtime).toMatchObject({ name: 'combo_trend_funding', mode: 'shadow' });
    expect(runtime.snapshot()).toMatchObject({
      strategy: 'COMBO_TREND_FUNDING',
      startDay: '2026-12-18',
      scheduler: { job: 'combo_trend_funding' },
    });
  });
});

describe('/ready and alerts see the new portfolios', () => {
  it('reports funding-xs and the combo as informational checks and alerts when disabled', async () => {
    const dataDir = tempDir();
    // A combo state from another paper equity: the combo disables itself.
    mkdirSync(path.join(dataDir, 'combo-trend-funding'), { recursive: true });
    writeFileSync(
      path.join(dataDir, 'combo-trend-funding', 'state.json'),
      JSON.stringify({
        version: 1,
        strategy: 'COMBO_TREND_FUNDING',
        definitionHash: 'x',
        paperEquityUsdt: 1,
        firstDecisionDayMs: Date.UTC(2026, 11, 18),
        lastProcessedDayMs: Date.UTC(2026, 11, 18),
        book: { equity: 1, peakEquity: 1, history: { trend: [], funding: [] } },
      }),
    );
    const config = testConfig({ strategies: shadowBoth });
    const port = new FakeTrendPort(syntheticTrendMarket({ symbols: [], fromMs: 0, days: 0 }));
    const funding = composeFundingXsShadow({
      settings: fundingXsSettings(config),
      exchange: port,
      dataDir,
      logger: silentTrendLogger,
    })!;
    const combo = composeComboTrendFunding({
      settings: comboTrendFundingSettings(config),
      sleeveDelaysMs: [120_000, 120_000],
      dataDir,
      logger: silentTrendLogger,
    })!;
    const portfolios = portfoliosFromDiagnostics({
      portfolioStrategies: {
        funding_xs: funding.snapshot(),
        combo_trend_funding: combo.snapshot(),
      },
    });
    expect(portfolios.map((p) => p.name)).toEqual(['funding_xs', 'combo_trend_funding']);
    const nowMs = Date.UTC(2027, 0, 10);
    const inputs = {
      nowMs,
      runtime: { status: 'RUNNING', startedAtMs: nowMs - 86_400_000, lastLoopTickAtMs: nowMs },
      marketData: { initialized: true, symbols: [] },
      storage: [],
      portfolios,
    } as const;
    const report = evaluateReadiness(inputs, {
      loopStaleMs: 60_000,
      marketDataStaleMs: 60_000,
    } as never);
    expect(report.checks.filter((c) => c.name.startsWith('strategy:')).map((c) => c.name)).toEqual([
      'strategy:funding_xs',
      'strategy:combo_trend_funding',
    ]);
    const alerts = evaluateAlertConditions(
      inputs,
      { disconnectedSinceMs: new Map(), directorySizes: [], recentBoots: 1 },
      { marketDataStaleMs: 60_000, wsDisconnectedMs: 60_000 } as never,
    );
    expect(alerts.map((a) => a.key)).toContain('PORTFOLIO_DISABLED:combo_trend_funding');
  });
});
