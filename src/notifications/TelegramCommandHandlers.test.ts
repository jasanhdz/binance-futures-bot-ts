import { describe, expect, it, vi } from 'vitest';
import { TelegramCommandHandlers } from './TelegramCommandHandlers';

function makeHandlers(overrides: { snapshot?: Record<string, number>; fail?: boolean } = {}) {
  const exchange = {
    getUSDTBalance: vi.fn().mockResolvedValue(500),
    getUSDTAccountSnapshot: vi.fn(async () => {
      if (overrides.fail) throw new Error('offline');
      return overrides.snapshot ?? {};
    }),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const handlers = new TelegramCommandHandlers({
    exchange,
    logger,
    getRuntimeSnapshot: () => ({
      isRunning: true,
      portfolioStrategies: {
        'trend-ensemble': { lastProcessedDay: '2026-12-16' },
        'funding-xs': { lastProcessedDay: null, disabledReason: 'STATE_MISMATCH' },
      },
    }),
    config: {
      environment: 'mainnet',
      mode: 'shadow',
      configPath: 'config/mainnet.yaml',
      configHash: 'a'.repeat(64),
      strategies: [
        { name: 'trend-ensemble', mode: 'shadow' },
        { name: 'funding-xs', mode: 'shadow' },
      ],
    },
  });
  return { handlers, exchange, logger };
}

describe('TelegramCommandHandlers', () => {
  it('lists only the read-only commands', () => {
    const { handlers } = makeHandlers();
    const help = handlers.handleHelp();
    for (const command of ['/status', '/account', '/config']) expect(help).toContain(command);
    for (const retired of ['/positions', '/trades', '/risk', '/brackets', '/reset_risk'])
      expect(help).not.toContain(retired);
  });

  it('reports the runtime and each portfolio in /status', async () => {
    const { handlers } = makeHandlers();
    const text = await handlers.handleStatus();
    expect(text).toContain('Running: **Sí**');
    expect(text).toContain('**MAINNET** · modo **SHADOW**');
    expect(text).toContain('trend-ensemble: último día **2026-12-16**');
    expect(text).toContain('funding-xs: último día **—** · ⚠️ STATE_MISMATCH');
  });

  it('shows the account snapshot, falling back to the wallet balance', async () => {
    const { handlers } = makeHandlers({
      snapshot: { walletBalance: 1000, equityTotal: 1010, availableBalance: 900 },
    });
    const text = await handlers.handleAccount();
    expect(text).toContain('Wallet: **$1000.00 USDT**');
    expect(text).toContain('Equity total: **$1010.00 USDT**');

    const failing = makeHandlers({ fail: true });
    expect(await failing.handlers.handleAccount()).toContain('Wallet: **$500.00 USDT**');
    expect(failing.logger.warn).toHaveBeenCalledWith(
      'telegram_account_snapshot_failed',
      expect.anything(),
    );
  });

  it('shows the effective config without secrets', async () => {
    const { handlers } = makeHandlers();
    const text = await handlers.handleConfig();
    expect(text).toContain('config/mainnet.yaml');
    expect(text).toContain('sha256 aaaaaaaaaaaa');
    expect(text).toContain('trend-ensemble: **shadow**');
  });
});
