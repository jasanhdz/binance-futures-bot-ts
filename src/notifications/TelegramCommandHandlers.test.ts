import { describe, expect, it, vi } from 'vitest';
import { TelegramCommandHandlers } from './TelegramCommandHandlers';

function makeHandlers(
  overrides: {
    snapshot?: Record<string, number>;
    fail?: boolean;
    resetRisk?: (reason: string, actor: string) => string;
  } = {},
) {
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
    resetRisk: overrides.resetRisk,
  });
  return { handlers, exchange, logger };
}

describe('TelegramCommandHandlers', () => {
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

  it('/reset_risk needs a reason and reports the trend latch outcome', async () => {
    const resetRisk = vi.fn(() => 'liberado');
    const { handlers, logger } = makeHandlers({ resetRisk });
    expect(await handlers.handleResetRisk('  ', 'telegram:42')).toContain('Uso: /reset_risk');
    expect(resetRisk).not.toHaveBeenCalled();
    expect(await handlers.handleResetRisk(' revisado ', 'telegram:42')).toBe('♻️ liberado');
    expect(resetRisk).toHaveBeenCalledWith('revisado', 'telegram:42');
    expect(logger.warn).toHaveBeenCalledWith('telegram_risk_reset', expect.anything());

    const unavailable = makeHandlers();
    expect(await unavailable.handlers.handleResetRisk('x', 'telegram:42')).toContain(
      'no disponible',
    );
  });
});
