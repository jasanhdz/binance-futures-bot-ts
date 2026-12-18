import { describe, expect, it, vi } from 'vitest';
import { TelegramCommandRouter } from './TelegramCommandRouter';
import {
  MemoryTelegramOffsetStore,
  TelegramBotCommandListener,
} from './TelegramBotCommandListener';
import type { TelegramCommandSpec } from './TelegramCommandTypes';

const specs: TelegramCommandSpec[] = [
  { name: 'status', kind: 'query', summary: 'estado del bot', run: () => 'ok' },
  {
    name: 'portfolio',
    kind: 'query',
    summary: 'pesos',
    usage: '[trend|funding|combo]',
    run: () => 'ok',
  },
  {
    name: 'reset_risk',
    kind: 'action',
    summary: 'libera el halt',
    usage: '<motivo>',
    run: () => 'ok',
  },
];

describe('Telegram command menu', () => {
  it('lists /help and the queries, and hides actions while they are disabled', () => {
    const router = new TelegramCommandRouter(specs, {
      allowedUserIds: ['1'],
      actionCommandsEnabled: false,
    });
    expect(router.menuCommands()).toEqual([
      { command: 'help', description: 'lista de comandos' },
      { command: 'status', description: 'estado del bot' },
      { command: 'portfolio', description: 'pesos [trend|funding|combo]' },
    ]);
  });

  it('includes actions, marked, when action commands are enabled', () => {
    const router = new TelegramCommandRouter(specs, {
      allowedUserIds: ['1'],
      actionCommandsEnabled: true,
    });
    expect(router.menuCommands().at(-1)).toEqual({
      command: 'reset_risk',
      description: '(acción) libera el halt <motivo>',
    });
  });

  it('registers the menu for each allowed chat on start and never leaks the token', async () => {
    const router = new TelegramCommandRouter(specs, {
      allowedUserIds: ['1'],
      actionCommandsEnabled: false,
    });
    const setMyCommandsForChat = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('boom SECRET-TOKEN'));
    const warn = vi.fn();
    const listener = new TelegramBotCommandListener({
      token: 'SECRET-TOKEN',
      client: { sendHtmlToChat: vi.fn(), setMyCommandsForChat },
      router,
      offsetStore: new MemoryTelegramOffsetStore(),
      menuChatIds: ['1', '2'],
      logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as never,
    });
    await listener.publishMenu();
    expect(setMyCommandsForChat).toHaveBeenCalledTimes(2);
    expect(setMyCommandsForChat.mock.calls[0][0]).toBe('1');
    expect(setMyCommandsForChat.mock.calls[0][1][0]).toEqual({
      command: 'help',
      description: 'lista de comandos',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET-TOKEN');
  });
});
