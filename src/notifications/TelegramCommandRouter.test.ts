import { describe, expect, it, vi } from 'vitest';
import { TelegramCommandRouter } from './TelegramCommandRouter';
import { type TelegramCommandHandlersPort } from './TelegramCommandTypes';

function handlers(): TelegramCommandHandlersPort {
  return {
    handleHelp: vi.fn(() => 'HELP'),
    handleStatus: vi.fn(async () => 'STATUS'),
    handleAccount: vi.fn(async () => 'ACCOUNT'),
    handlePositions: vi.fn(async () => 'POSITIONS'),
    handleTrade: vi.fn(async () => 'TRADE'),
    handleTrades: vi.fn(async () => 'TRADES'),
    handleConfig: vi.fn(async () => 'CONFIG'),
    handleRisk: vi.fn(async () => 'RISK'),
    handleBrackets: vi.fn(async () => 'BRACKETS'),
    handleResetRisk: vi.fn(async () => 'RESET'),
  };
}

describe('TelegramCommandRouter', () => {
  it('responds to /help', async () => {
    const h = handlers();
    const router = new TelegramCommandRouter(h, { allowedChatIds: ['123'], now: () => 1000 });

    await expect(router.handleMessage({ chatId: '123', text: '/help' })).resolves.toBe('HELP');
    expect(h.handleHelp).toHaveBeenCalled();
  });

  it('responds with help for unknown commands', async () => {
    const h = handlers();
    const router = new TelegramCommandRouter(h, { allowedChatIds: ['123'], now: () => 1000 });

    await expect(router.handleMessage({ chatId: '123', text: '/wat' })).resolves.toBe('HELP');
    expect(h.handleHelp).toHaveBeenCalled();
  });

  it('blocks unauthorized chats', async () => {
    const router = new TelegramCommandRouter(handlers(), {
      allowedChatIds: ['123'],
      now: () => 1000,
    });

    await expect(router.handleMessage({ chatId: '999', text: '/status' })).resolves.toBe(
      'Unauthorized.',
    );
  });

  it('rate limits a second command from the same chat', async () => {
    let now = 1000;
    const router = new TelegramCommandRouter(handlers(), {
      allowedChatIds: ['123'],
      rateLimitMs: 2000,
      now: () => now,
    });

    await expect(router.handleMessage({ chatId: '123', text: '/status' })).resolves.toBe('STATUS');
    now = 1500;
    await expect(router.handleMessage({ chatId: '123', text: '/account' })).resolves.toBe(
      'Espera un momento antes de enviar otro comando.',
    );
  });

  it('passes /trade symbol argument to handler for authorized chat', async () => {
    const h = handlers();
    const router = new TelegramCommandRouter(h, { allowedChatIds: ['123'], now: () => 1000 });

    await router.handleMessage({ chatId: '123', text: '/trade LINKUSDT' });

    expect(h.handleTrade).toHaveBeenCalledWith('LINKUSDT');
  });

  it('routes /trades to handler for authorized chat', async () => {
    const h = handlers();
    const router = new TelegramCommandRouter(h, { allowedChatIds: ['123'], now: () => 1000 });

    await expect(router.handleMessage({ chatId: '123', text: '/trades' })).resolves.toBe('TRADES');
    expect(h.handleTrades).toHaveBeenCalled();
  });

  it('routes /risk, /config and /brackets to their read-only handlers', async () => {
    let now = 1000;
    const h = handlers();
    const router = new TelegramCommandRouter(h, { allowedChatIds: ['123'], now: () => now });

    await expect(router.handleMessage({ chatId: '123', text: '/risk' })).resolves.toBe('RISK');
    now += 5000;
    await expect(router.handleMessage({ chatId: '123', text: '/config' })).resolves.toBe('CONFIG');
    now += 5000;
    await expect(router.handleMessage({ chatId: '123', text: '/brackets' })).resolves.toBe(
      'BRACKETS',
    );
  });

  it.each([
    '/signal ETHUSDT',
    '/riskmode RISK_OFF',
    '/blocks',
    '/momentum',
    '/probe',
    '/report today',
  ])('treats removed command %s as unknown (help)', async (text) => {
    const h = handlers();
    const router = new TelegramCommandRouter(h, { allowedChatIds: ['123'], now: () => 1000 });
    await expect(router.handleMessage({ chatId: '123', text })).resolves.toBe('HELP');
  });

  it('allows /reset_risk only for explicitly allowed user ids and passes the reason', async () => {
    const h = handlers();
    let now = 1000;
    const router = new TelegramCommandRouter(h, {
      allowedChatIds: ['123'],
      allowedUserIds: ['42'],
      now: () => (now += 5000),
    });
    await expect(
      router.handleMessage({ chatId: '123', text: '/reset_risk reviewed', fromUserId: '7' }),
    ).resolves.toContain('Unauthorized');
    await expect(
      router.handleMessage({ chatId: '123', text: '/reset_risk reviewed' }),
    ).resolves.toContain('Unauthorized');
    expect(h.handleResetRisk).not.toHaveBeenCalled();
    await expect(
      router.handleMessage({
        chatId: '123',
        text: '/reset_risk reviewed losses',
        fromUserId: '42',
        fromUsername: 'owner',
      }),
    ).resolves.toBe('RESET');
    expect(h.handleResetRisk).toHaveBeenCalledWith('reviewed losses', 'telegram:42:owner');
  });
});
