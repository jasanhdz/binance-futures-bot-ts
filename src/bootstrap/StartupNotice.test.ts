import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/loadConfig';
import { REPO_ROOT } from '../config/secrets';
import { formatStartupNotice } from '../notifications/StartupMessage';
import { testSecrets } from '../testing/testConfig';
import { startupBannerFields, startupNoticeInput } from './StartupBanner';

const build = { commit: 'c3da1cf4f6b0'.padEnd(40, '0'), dirty: false, label: 'c3da1cf4f6b0' };
const paths = { dataDir: '/tmp/bot-data', logsDir: '/tmp/bot-logs' };
const identity = { user: 'operator', hostname: 'vps-1', platform: 'linux', release: '6.8.0' };

function fieldsFor(file: string) {
  const loaded = loadConfig({
    path: `${REPO_ROOT}/config/${file}`,
    secrets: testSecrets(),
    secretProblems: 'warn',
  });
  return {
    loaded,
    fields: startupBannerFields({
      config: loaded.config,
      loaded,
      secrets: testSecrets(),
      build,
      paths,
    }),
  };
}

describe('startup notice (one Telegram message)', () => {
  it('keyless mainnet shadow, micro off, three portfolios', () => {
    const { loaded, fields } = fieldsFor('mainnet.yaml');
    const text = formatStartupNotice(
      startupNoticeInput(
        fields,
        {
          identity,
          // The public-only exchange reports the paper equity: never shown as a wallet.
          account: { walletBalance: 1000, equityTotal: 1000, availableBalance: 1000 },
          positions: [],
        },
        {
          keyless: true,
          portfolios: {
            trend: { equity: 10_000, lastProcessedDay: '2026-12-16', grossExposure: 1 },
            funding: { equity: 10_012.5, lastProcessedDay: '2026-12-16', grossExposure: 0.8 },
            combo: { equity: null, lastProcessedDay: null, grossExposure: null },
          },
        },
      ),
    );
    expect(text).toBe(
      [
        '🟢 Berzerker iniciado',
        'Entorno MAINNET · modo SHADOW (sin órdenes)',
        `Versión c3da1cf · config config/mainnet.yaml ← config/base.yaml · sha256 ${loaded.hash.slice(0, 12)}`,
        'Host vps-1 · cuenta sin llaves (solo datos públicos)',
        '',
        '📈 Tendencia (ens-1d-LS) · shadow',
        'Capital papel 10.000,00 USDT · 12 símbolos · último día 2026-12-16 · exposición bruta 1,00×',
        '',
        '💱 Funding (xs-7d-r1d) · shadow',
        'Capital papel 10.012,50 USDT (inicial 10.000,00) · 12 símbolos · último día 2026-12-16 · exposición bruta 0,80×',
        '',
        '🧩 Combo H6 (combo-trend-funding-v1) · shadow',
        'Capital papel 10.000,00 USDT · desde 2026-12-18 · último día pendiente',
      ].join('\n'),
    );
    expect(text).not.toMatch(/1000|[Ww]allet|Micro|Símbolos|No configured|OS |User|operator/);
  });

  it('testnet live with micro on, keys and a restart', () => {
    const { fields } = fieldsFor('testnet-live.yaml');
    const text = formatStartupNotice(
      startupNoticeInput(
        fields,
        {
          identity,
          account: { walletBalance: 4_998.25, equityTotal: 5_001.5, availableBalance: 4_900 },
          positions: [],
        },
        { keyless: false, previousBootAgoMs: 180_000, portfolios: {} },
      ),
    );
    const lines = text.split('\n');
    expect(lines[0]).toBe(
      '🔄 Berzerker-testnet-validation reiniciado (arranque anterior hace 3 min)',
    );
    expect(text).toContain('Entorno TESTNET · modo LIVE (órdenes reales)');
    expect(text).toContain(
      'cuenta: wallet 4.998,25 USDT · equity 5.001,50 USDT · disponible 4.900,00 USDT',
    );
    expect(text).toMatch(/\n\n⚡ Micro-burst · live\nSímbolos \(\d+\): [A-Z]+ /);
    expect(text).toMatch(
      /\nRiesgo \d+,\d{2} % del equity por operación · apalancamiento máx\. \d+× · \d+ posición\(es\) abierta\(s\) · máx\. \d+ operaciones\/día · stop diario \d+,\d % · pausa tras \d+ pérdidas netas\n/,
    );
    expect(text).toContain('💼 Posiciones: ninguna');
    expect(text).not.toMatch(/Tendencia|Funding|Combo/);
  });

  it('never carries secrets', () => {
    for (const file of ['mainnet.yaml', 'testnet-live.yaml', 'testnet-trend-live.yaml']) {
      const { fields } = fieldsFor(file);
      const text = formatStartupNotice(
        startupNoticeInput(
          fields,
          { identity, account: { walletBalance: 1 }, positions: [] },
          { keyless: false, portfolios: {} },
        ),
      );
      for (const secret of Object.values(testSecrets()))
        if (typeof secret === 'string' && secret.length >= 6) expect(text).not.toContain(secret);
      expect(text).not.toMatch(/api[_ ]?key|secret|token/i);
    }
  });
});
