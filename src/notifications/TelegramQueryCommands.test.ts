import { describe, expect, it } from 'vitest';
import type {
  PaperDayRecord,
  PaperPortfolioState,
} from '../strategies/portfolio/application/PaperPortfolioStore';
import type {
  ComboDayRecord,
  ComboState,
} from '../strategies/combo-trend-funding/application/ComboTrendFundingShadow';
import {
  comboPortfolioView,
  paperPortfolioView,
  type PortfolioQueryResult,
} from './PortfolioQueryView';
import {
  formatAlerts,
  formatHealth,
  formatPortfolioPnl,
  formatPortfolioWeights,
  formatStatus,
  parsePortfolioArg,
  queryCommandSpecs,
  type ServerMonitorView,
  type TelegramQuerySources,
} from './TelegramQueryCommands';

const DAY = 86_400_000;
const D0 = Date.parse('2026-12-01T00:00:00Z');
const NOW = Date.parse('2026-12-17T10:00:00Z');

function paperDay(
  index: number,
  equity: number,
  drawdown: number,
  weights: Record<string, number>,
) {
  return {
    dayOpenMs: D0 + index * DAY,
    day: new Date(D0 + index * DAY).toISOString().slice(0, 10),
    equity,
    drawdown,
    targets: {
      weights,
      signals: {},
      grossExposure: Object.values(weights).reduce((s, w) => s + Math.abs(w), 0),
    },
  } as unknown as PaperDayRecord;
}

/** 10 days of a 10.000 USDT trend book: ends at 10.150, worst DD -2,1 %. */
export function trendFixture() {
  const equities = [10_000, 10_050, 9_950, 9_840, 9_900, 10_020, 10_100, 10_080, 10_120, 10_150];
  let peak = 0;
  const days = equities.map((equity, i) => {
    peak = Math.max(peak, equity);
    return paperDay(i, equity, equity / peak - 1, { BTCUSDT: 0.2, ETHUSDT: -0.13, SOLUSDT: 0 });
  });
  const state = {
    version: 1,
    strategy: 'TREND_ENSEMBLE',
    paperEquityUsdt: 10_000,
    firstDecisionDayMs: D0,
    lastProcessedDayMs: D0 + 9 * DAY,
    lastEquity: 10_150,
    peakEquity: 10_150,
    totals: { fees: 6, slippage: 2, funding: 1.234, tradedNotional: 0, fills: 4 },
  } as unknown as PaperPortfolioState;
  return paperPortfolioView('trend', state, days);
}

function comboFixture() {
  const state = {
    paperEquityUsdt: 10_000,
    firstDecisionDayMs: Date.parse('2026-12-14T00:00:00Z'),
    lastProcessedDayMs: Date.parse('2026-12-16T00:00:00Z'),
    book: { equity: 9_990, peakEquity: 10_010 },
    totals: { rebalanceCost: 0.5, fundingPaid: -3.21, tradingCosts: 1.5 },
  } as unknown as ComboState;
  const days = [
    { dayOpenMs: state.firstDecisionDayMs, equity: 10_000, drawdown: 0, weights: null },
    {
      dayOpenMs: state.firstDecisionDayMs + DAY,
      equity: 10_010,
      drawdown: 0,
      weights: { trend: 0.5, funding: 0.5 },
    },
    {
      dayOpenMs: state.lastProcessedDayMs,
      equity: 9_990,
      drawdown: 9_990 / 10_010 - 1,
      weights: { trend: 0.55, funding: 0.45 },
      grossExposure: 0.8,
      netExposure: -0.1,
    },
  ] as unknown as ComboDayRecord[];
  return comboPortfolioView(state, days);
}

describe('portfolio views', () => {
  it('derives day, week, total, max drawdown, costs and funding from the stores', () => {
    const view = trendFixture();
    expect(view.dayPnl).toBeCloseTo(30);
    expect(view.weekPnl).toBeCloseTo(10_150 - 9_950); // close of 2026-12-03 (7 days before 12-10)
    expect(view.totalPnl).toBeCloseTo(150);
    expect(view.totalReturn).toBeCloseTo(0.015);
    expect(view.maxDrawdown).toBeCloseTo(9_840 / 10_050 - 1);
    expect(view.costsUsdt).toBeCloseTo(8);
    expect(view.grossExposure).toBeCloseTo(0.33);
    expect(view.netExposure).toBeCloseTo(0.07);
  });

  it('uses the start capital as the week base for a young book (combo from its start)', () => {
    const view = comboFixture();
    expect(view.startDay).toBe('2026-12-14');
    expect(view.weekPnl).toBeCloseTo(-10);
    expect(view.dayPnl).toBeCloseTo(-20);
    expect(view.costsUsdt).toBeCloseTo(2);
    expect(view.weights).toEqual({ trend: 0.55, funding: 0.45 });
  });
});

describe('query replies (fixtures)', () => {
  it('/portfolio trend', () => {
    expect(formatPortfolioWeights(trendFixture())).toBe(
      [
        '<b>📈 Tendencia</b> (shadow) · 2026-12-10',
        'Exposición bruta 0,33× · neta +0,07×',
        '<pre>BTC  +20,0 %',
        'ETH  -13,0 %</pre>',
      ].join('\n'),
    );
  });

  it('/portfolio combo shows the sleeves', () => {
    expect(formatPortfolioWeights(comboFixture())).toContain(
      '<pre>Tendencia  55,0 %\nFunding    45,0 %</pre>',
    );
  });

  it('/pnl trend', () => {
    expect(formatPortfolioPnl(trendFixture())).toBe(
      [
        '<b>📈 Tendencia</b> (shadow) · desde 2026-12-01 · 10 días',
        '<pre>Capital       10.150,00 USDT (inicial 10.000,00)',
        'Día 12-10     +30,00 USDT  +0,30 %',
        'Semana (7 d)  +200,00 USDT  +2,01 %',
        'Total         +150,00 USDT  +1,50 %',
        'DD máx        2,09 % (actual 0,00 %)',
        'Costes        8,00 USDT',
        'Funding       1,23 USDT pagado</pre>',
      ].join('\n'),
    );
  });

  it('/pnl combo counts from its start', () => {
    const text = formatPortfolioPnl(comboFixture());
    expect(text).toContain('<b>🧩 Combo H6</b> (shadow) · desde su inicio 2026-12-14 · 3 días');
    expect(text).toContain('Funding       3,21 USDT cobrado');
  });

  it('/status', () => {
    const reply = formatStatus(
      {
        environment: 'mainnet',
        mode: 'shadow',
        version: 'abc123def456',
        startedAtMs: NOW - 3.5 * 3_600_000,
        runtimeStatus: 'RUNNING',
        ready: true,
        strategies: [
          { name: 'trend-ensemble', mode: 'shadow' },
          { name: 'funding-xs', mode: 'shadow' },
        ],
      },
      0,
      { status: 'ok', updatedAtMs: NOW - 30_000, alerts: [] },
      NOW,
    );
    expect(reply.html).toBe(
      [
        '<b>📡 Estado</b>',
        'Entorno <code>mainnet</code> · modo <code>shadow</code>',
        'Versión <code>abc123def456</code>',
        'En marcha desde hace 3,5 h (RUNNING)',
        'Ready: ✅ sí',
        'Avisos activos: 0 del bot · 0 del servidor',
        'Estrategias: trend-ensemble <code>shadow</code> · funding-xs <code>shadow</code>',
      ].join('\n'),
    );
  });

  it('/health with a failing check and no server monitor state', () => {
    const reply = formatHealth(
      {
        ready: false,
        checks: [
          { name: 'runtime', ok: true },
          { name: 'market_data', ok: false, reason: 'STALE:BTCUSDT' },
        ],
      },
      { status: 'missing' },
      NOW,
    );
    expect(reply.html).toBe(
      [
        '<b>🩺 Salud</b>',
        'Bot: ❌ no listo (/ready)',
        '<pre>✅ runtime',
        '❌ market_data  STALE:BTCUSDT</pre>',
        'Servidor: sin datos (el monitor del servidor no ha escrito su estado)',
      ].join('\n'),
    );
  });

  it('/health flags a stale server monitor', () => {
    const reply = formatHealth(
      { ready: true, checks: [] },
      { status: 'ok', updatedAtMs: NOW - 3_600_000, alerts: [] },
      NOW,
    );
    expect(reply.html).toContain('Servidor: ✅ sin avisos · monitor actualizado hace 60 min');
    expect(reply.html).toContain('⚠️ El monitor del servidor no se actualiza desde hace 60 min');
  });

  it('/alerts lists bot and server alerts with since-when', () => {
    const server: ServerMonitorView = {
      status: 'ok',
      updatedAtMs: NOW,
      alerts: [
        {
          key: 'DISK:/',
          title: 'Disco casi lleno',
          message: '/ al 91 %',
          sinceMs: NOW - 2 * 3_600_000,
        },
      ],
    };
    const reply = formatAlerts(
      [{ key: 'MARKET_DATA_STALE:BTCUSDT', message: 'BTCUSDT: sin datos', sinceMs: NOW - 720_000 }],
      server,
      NOW,
    );
    expect(reply.html).toBe(
      [
        '<b>🚨 Avisos activos</b>',
        '<b>Bot</b>',
        '• <code>MARKET_DATA_STALE:BTCUSDT</code> — desde hace 12 min (17/12 09:48 UTC)',
        '  BTCUSDT: sin datos',
        '<b>Servidor</b>',
        '• <b>Disco casi lleno</b> — desde hace 2,0 h (17/12 08:00 UTC)',
        '  / al 91 %',
      ].join('\n'),
    );
  });

  it('/alerts with nothing active', () => {
    expect(formatAlerts([], { status: 'ok', updatedAtMs: NOW, alerts: [] }, NOW).html).toBe(
      '<b>🚨 Avisos activos</b>\n<b>Bot</b>: ninguno ✅\n<b>Servidor</b>: ninguno ✅',
    );
  });

  it('escapes HTML special characters in every dynamic value', () => {
    const nasty = '<script>&"x"</script> **b** `c`';
    const reply = formatAlerts(
      [{ key: `K<${nasty}>`, message: nasty, sinceMs: NOW }],
      {
        status: 'ok',
        updatedAtMs: NOW,
        alerts: [{ key: 'k', title: nasty, message: nasty, sinceMs: NOW }],
      },
      NOW,
    );
    expect(reply.html).not.toContain('<script>');
    expect(reply.html).toContain('&lt;script&gt;&amp;&quot;x&quot;&lt;/script&gt; **b** `c`');
    // Only the tags the formatter emits remain.
    const tags = reply.html.match(/<\/?[a-z]+>/g) ?? [];
    expect(new Set(tags)).toEqual(new Set(['<b>', '</b>', '<code>', '</code>']));
    const status = formatStatus(
      {
        environment: 'a<b',
        mode: 'c&d',
        version: '"v"',
        startedAtMs: NOW,
        runtimeStatus: '<RUNNING>',
        ready: null,
        strategies: [{ name: 'x>y', mode: 'shadow' }],
      },
      0,
      { status: 'disabled' },
      NOW,
    ).html;
    expect(status).toContain('<code>a&lt;b</code>');
    expect(status).toContain('<code>c&amp;d</code>');
    expect(status).toContain('&quot;v&quot;');
    expect(status).toContain('(&lt;RUNNING&gt;)');
    expect(status).toContain('x&gt;y');
  });

  it('caps long alert lists', () => {
    const alerts = Array.from({ length: 14 }, (_, i) => ({
      key: `K${i}`,
      message: 'm',
      sinceMs: NOW - i,
    }));
    expect(formatAlerts(alerts, { status: 'disabled' }, NOW).html).toContain('… y 4 más');
  });
});

describe('queryCommandSpecs', () => {
  const portfolios: PortfolioQueryResult[] = [
    { kind: 'trend', view: trendFixture() },
    { kind: 'funding', unavailable: 'Sin datos todavía (aún no ha procesado su primer día).' },
    { kind: 'combo', view: comboFixture() },
  ];
  const sources: TelegramQuerySources = {
    status: async () => ({
      environment: 'mainnet',
      mode: 'shadow',
      version: 'v',
      startedAtMs: NOW,
      runtimeStatus: 'RUNNING',
      ready: null,
      strategies: [],
    }),
    readiness: async () => {
      throw new Error('probe failed');
    },
    portfolios: () => portfolios,
    botAlerts: () => [],
    serverMonitor: () => ({ status: 'disabled' }),
  };
  const specs = Object.fromEntries(queryCommandSpecs(sources, () => NOW).map((s) => [s.name, s]));
  const run = async (name: string, args: string[] = []) =>
    (await specs[name].run({ args, chatId: '1', userId: '1', actor: 'telegram:1' })) as {
      html: string;
    };

  it('are all read-only queries', () => {
    expect(Object.values(specs).every((spec) => spec.kind === 'query')).toBe(true);
    expect(Object.keys(specs)).toEqual(['status', 'portfolio', 'pnl', 'health', 'alerts']);
  });

  it('/portfolio without argument shows every enabled portfolio', async () => {
    const reply = await run('portfolio');
    expect(reply.html).toContain('📈 Tendencia');
    expect(reply.html).toContain('<b>💱 Funding</b> (shadow)\nSin datos todavía');
    expect(reply.html).toContain('🧩 Combo H6');
  });

  it('/pnl combo filters; a bad argument shows the usage', async () => {
    const combo = await run('pnl', ['combo']);
    expect(combo.html).toContain('Combo H6');
    expect(combo.html).not.toContain('Tendencia</b>');
    expect((await run('pnl', ['<x>'])).html).toBe('Uso: <code>/pnl [trend|funding|combo]</code>');
  });

  it('/status and /health survive a failing /ready probe', async () => {
    expect((await run('status')).html).toContain('Ready: n/d');
    expect((await run('health')).html).toContain('Bot: ⚠️ /ready no disponible');
  });

  it('parses portfolio aliases', () => {
    expect(parsePortfolioArg('Tendencia')).toBe('trend');
    expect(parsePortfolioArg('funding-xs')).toBe('funding');
    expect(parsePortfolioArg('h6')).toBe('combo');
    expect(parsePortfolioArg(undefined)).toBeUndefined();
    expect(parsePortfolioArg('micro')).toBeNull();
  });
});
