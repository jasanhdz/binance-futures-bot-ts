import { describe, expect, it, vi } from 'vitest';
import { accountCommandSpecs, resetRiskCommandSpec } from './AccountTelegramCommands';
import { TelegramCommandRouter } from './TelegramCommandRouter';
import type {
  TelegramCommandHandlersPort,
  TelegramCommandRouterOptions,
  TelegramCommandSpec,
  TelegramInboundMessage,
} from './TelegramCommandTypes';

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

const OWNER = '42';
const ALERTS_CHAT = '-100777';

function setup(
  options: Partial<TelegramCommandRouterOptions> = {},
  extra: TelegramCommandSpec[] = [],
) {
  const h = handlers();
  const status = vi.fn(() => 'STATUS');
  const logger = { info: vi.fn(), warn: vi.fn() };
  let now = 1_000_000;
  const router = new TelegramCommandRouter(
    [
      { name: 'status', kind: 'query', summary: 'estado', run: status },
      ...accountCommandSpecs(h),
      resetRiskCommandSpec(h),
      ...extra,
    ],
    {
      allowedUserIds: [OWNER],
      alertsChatId: ALERTS_CHAT,
      actionCommandsEnabled: false,
      logger,
      // Each call advances 5 s: no rate limiting unless a test pins the clock.
      now: () => (now += 5_000),
      ...options,
    },
  );
  return { router, h, status, logger };
}

const privateMsg = (text: string, userId = OWNER): TelegramInboundMessage => ({
  chatId: userId,
  chatType: 'private',
  fromUserId: userId,
  fromUsername: 'owner',
  text,
});

describe('TelegramCommandRouter authorization', () => {
  it('answers an allowed user in a private chat', async () => {
    const { router, status } = setup();
    await expect(router.handleMessage(privateMsg('/status'))).resolves.toBe('STATUS');
    expect(status).toHaveBeenCalledTimes(1);
  });

  it('answers an allowed user in the alerts chat (group)', async () => {
    const { router } = setup();
    await expect(
      router.handleMessage({
        chatId: ALERTS_CHAT,
        chatType: 'supergroup',
        fromUserId: OWNER,
        text: '/status@berzerker_bot',
      }),
    ).resolves.toBe('STATUS');
  });

  it('ignores (no reply) and logs a sender not in TELEGRAM_ALLOWED_USER_IDS', async () => {
    const { router, status, logger } = setup();
    await expect(router.handleMessage(privateMsg('/status', '7'))).resolves.toBeUndefined();
    await expect(
      router.handleMessage({
        chatId: ALERTS_CHAT,
        chatType: 'group',
        fromUserId: '7',
        text: '/status',
      }),
    ).resolves.toBeUndefined();
    expect(status).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'telegram_command_unauthorized',
      expect.objectContaining({ userId: '7', command: 'status' }),
    );
  });

  it('ignores an allowed user writing from another group (others would read the reply)', async () => {
    const { router, status } = setup();
    await expect(
      router.handleMessage({
        chatId: '-100999',
        chatType: 'group',
        fromUserId: OWNER,
        text: '/status',
      }),
    ).resolves.toBeUndefined();
    expect(status).not.toHaveBeenCalled();
  });

  it('ignores messages without a sender and private chats that are not the sender', async () => {
    const { router } = setup();
    await expect(
      router.handleMessage({ chatId: ALERTS_CHAT, chatType: 'group', text: '/status' }),
    ).resolves.toBeUndefined();
    await expect(
      router.handleMessage({
        chatId: '555',
        chatType: 'private',
        fromUserId: OWNER,
        text: '/status',
      }),
    ).resolves.toBeUndefined();
  });

  it('ignores everyone when no user is allowed', async () => {
    const { router } = setup({ allowedUserIds: [] });
    await expect(router.handleMessage(privateMsg('/status'))).resolves.toBeUndefined();
  });

  it('logs repeated unauthorized attempts at most once a minute', async () => {
    const { router, logger } = setup({ now: () => 1_000 });
    for (let i = 0; i < 5; i++) await router.handleMessage(privateMsg('/status', '7'));
    expect(
      logger.warn.mock.calls.filter(([event]) => event === 'telegram_command_unauthorized'),
    ).toHaveLength(1);
  });

  it('ignores plain text', async () => {
    const { router } = setup();
    await expect(router.handleMessage(privateMsg('hola'))).resolves.toBeUndefined();
  });
});

describe('TelegramCommandRouter dispatch', () => {
  it('routes the account queries with their arguments', async () => {
    const { router, h } = setup();
    await expect(router.handleMessage(privateMsg('/trade LINKUSDT'))).resolves.toBe('TRADE');
    expect(h.handleTrade).toHaveBeenCalledWith('LINKUSDT');
    await expect(router.handleMessage(privateMsg('/risk'))).resolves.toBe('RISK');
    await expect(router.handleMessage(privateMsg('/BRACKETS'))).resolves.toBe('BRACKETS');
  });

  it('answers an unknown command with a pointer to /help (escaped)', async () => {
    const { router } = setup();
    await expect(router.handleMessage(privateMsg('/<b>x'))).resolves.toEqual({
      html: 'Comando desconocido: <code>/&lt;b&gt;x</code>. Usa /help.',
    });
  });

  it('extends: a later registration adds a command to /help', async () => {
    const { router } = setup();
    router.register({ name: 'ping', kind: 'query', summary: 'pong', run: () => 'PONG' });
    await expect(router.handleMessage(privateMsg('/ping'))).resolves.toBe('PONG');
    const help = (await router.handleMessage(privateMsg('/help'))) as { html: string };
    expect(help.html).toContain('/ping — pong');
  });

  it('/help lists queries and marks /reset_risk as a (disabled) action', async () => {
    const { router } = setup();
    const help = (await router.handleMessage(privateMsg('/help'))) as { html: string };
    expect(help.html).toContain('/status — estado');
    expect(help.html).toContain('/trade &lt;SÍMBOLO&gt; — detalle de una operación activa');
    expect(help.html).toContain(
      '/reset_risk &lt;motivo&gt; — libera el halt por pérdidas consecutivas <i>(acción, desactivada)</i>',
    );
    expect(help.html.indexOf('/status')).toBeLessThan(help.html.indexOf('<b>Acciones</b>'));
  });
});

describe('TelegramCommandRouter action gating', () => {
  it('refuses /reset_risk while telegram.action_commands_enabled is false', async () => {
    const { router, h, logger } = setup({ actionCommandsEnabled: false });
    const reply = (await router.handleMessage(privateMsg('/reset_risk revisado'))) as {
      html: string;
    };
    expect(reply.html).toContain('desactivada');
    expect(reply.html).toContain('telegram.action_commands_enabled: false');
    expect(h.handleResetRisk).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'telegram_action_command_disabled',
      expect.objectContaining({ command: 'reset_risk' }),
    );
  });

  it('runs /reset_risk with reason and actor when actions are enabled', async () => {
    const { router, h } = setup({ actionCommandsEnabled: true });
    await expect(router.handleMessage(privateMsg('/reset_risk reviewed losses'))).resolves.toBe(
      'RESET',
    );
    expect(h.handleResetRisk).toHaveBeenCalledWith('reviewed losses', 'telegram:42:owner');
    const help = (await router.handleMessage(privateMsg('/help'))) as { html: string };
    expect(help.html).toContain('<i>(acción)</i>');
  });

  it('never runs an action for an unauthorized sender, even when enabled', async () => {
    const { router, h } = setup({ actionCommandsEnabled: true });
    await expect(router.handleMessage(privateMsg('/reset_risk x', '7'))).resolves.toBeUndefined();
    expect(h.handleResetRisk).not.toHaveBeenCalled();
  });
});

describe('TelegramCommandRouter rate limiting', () => {
  it('enforces a minimum interval, warns once, then drops silently', async () => {
    let now = 1_000;
    const { router, status } = setup({ now: () => now, minIntervalMs: 1_000 });
    await expect(router.handleMessage(privateMsg('/status'))).resolves.toBe('STATUS');
    now += 200;
    await expect(router.handleMessage(privateMsg('/status'))).resolves.toContain(
      'Demasiados comandos',
    );
    now += 200;
    await expect(router.handleMessage(privateMsg('/status'))).resolves.toBeUndefined();
    now += 2_000;
    await expect(router.handleMessage(privateMsg('/status'))).resolves.toBe('STATUS');
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('caps commands per window', async () => {
    let now = 0;
    const { router, status } = setup({
      now: () => now,
      minIntervalMs: 0,
      maxPerWindow: 3,
      windowMs: 60_000,
    });
    for (let i = 0; i < 3; i++) {
      now += 1_000;
      await expect(router.handleMessage(privateMsg('/status'))).resolves.toBe('STATUS');
    }
    now += 1_000;
    await expect(router.handleMessage(privateMsg('/status'))).resolves.toContain(
      'Demasiados comandos',
    );
    now += 60_000;
    await expect(router.handleMessage(privateMsg('/status'))).resolves.toBe('STATUS');
    expect(status).toHaveBeenCalledTimes(4);
  });
});
