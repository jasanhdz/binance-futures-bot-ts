import { describe, expect, it, vi } from 'vitest';
import { TelegramCommandRouter } from './TelegramCommandRouter';
import { type TelegramCommandHandlersPort } from './TelegramCommandTypes';

function handlers(): TelegramCommandHandlersPort {
  return {
    handleHelp: vi.fn(() => 'HELP'),
    handleStatus: vi.fn(async () => 'STATUS'),
    handleAccount: vi.fn(async () => 'ACCOUNT'),
    handleConfig: vi.fn(async () => 'CONFIG'),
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

  it('routes /status, /account and /config to their read-only handlers', async () => {
    let now = 0;
    const h = handlers();
    const router = new TelegramCommandRouter(h, { allowedChatIds: ['123'], now: () => now });
    for (const [text, expected] of [
      ['/status', 'STATUS'],
      ['/account@berzerker_bot', 'ACCOUNT'],
      ['/config', 'CONFIG'],
    ]) {
      now += 10_000;
      await expect(router.handleMessage({ chatId: '123', text })).resolves.toBe(expected);
    }
  });

  it('answers retired micro-burst commands with the help text', async () => {
    let now = 0;
    const h = handlers();
    const router = new TelegramCommandRouter(h, { allowedChatIds: ['123'], now: () => now });
    for (const text of ['/positions', '/trades', '/risk', '/brackets', '/reset_risk why']) {
      now += 10_000;
      await expect(router.handleMessage({ chatId: '123', text, fromUserId: '7' })).resolves.toBe(
        'HELP',
      );
    }
  });
});
