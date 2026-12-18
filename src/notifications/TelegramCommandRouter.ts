/**
 * Inbound command router of the alerts bot: a registry of commands (`TelegramCommandSpec`),
 * authorization, rate limiting and the /help text built from the registry.
 *
 * Authorization (owner decision): only senders in TELEGRAM_ALLOWED_USER_IDS are answered,
 * and only in a private chat with the bot or in the alerts chat (TELEGRAM_CHAT_ID). Anything
 * else is ignored without a reply (a reply would confirm the bot exists) and logged
 * (`telegram_command_unauthorized`, at most once per sender and minute).
 *
 * `action` commands (state-changing, e.g. /reset_risk) also need
 * `telegram.action_commands_enabled`; enabling the queries never enables actions.
 */
import { escapeTelegramHtml } from './TelegramHtml';
import type {
  ParsedTelegramCommand,
  TelegramCommandResponse,
  TelegramCommandRouterOptions,
  TelegramCommandSpec,
  TelegramInboundMessage,
} from './TelegramCommandTypes';

const UNAUTHORIZED_LOG_EVERY_MS = 60_000;

export class TelegramCommandRouter {
  private readonly commands = new Map<string, TelegramCommandSpec>();
  private readonly allowedUserIds: Set<string>;
  private readonly recentByUser = new Map<string, number[]>();
  private readonly rateLimitNoticeAt = new Map<string, number>();
  private readonly unauthorizedLoggedAt = new Map<string, number>();
  private readonly minIntervalMs: number;
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(
    commands: readonly TelegramCommandSpec[],
    private readonly options: TelegramCommandRouterOptions,
  ) {
    for (const command of commands) this.register(command);
    this.allowedUserIds = new Set(options.allowedUserIds.map(String).filter(Boolean));
    this.minIntervalMs = options.minIntervalMs ?? 1_000;
    this.maxPerWindow = options.maxPerWindow ?? 10;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  /** Adds a command (a later registration with the same name replaces the earlier one). */
  register(command: TelegramCommandSpec): void {
    this.commands.set(command.name.toLowerCase(), command);
  }

  commandNames(): string[] {
    return ['help', ...[...this.commands.keys()].filter((name) => name !== 'help')];
  }

  async handleMessage(
    message: TelegramInboundMessage,
  ): Promise<TelegramCommandResponse | undefined> {
    const text = message.text?.trim();
    if (!text || !text.startsWith('/')) return undefined;
    const command = this.parse(text);

    if (!this.isAuthorized(message)) {
      this.logUnauthorized(message, command.name);
      return undefined;
    }
    const userId = String(message.fromUserId);

    const limited = this.rateLimit(userId);
    if (limited === 'drop') return undefined;
    if (limited === 'notify')
      return 'Demasiados comandos seguidos; espera unos segundos antes de repetir.';

    if (command.name === 'help') return this.help();
    const spec = this.commands.get(command.name);
    if (!spec)
      return {
        html: `Comando desconocido: <code>/${escapeTelegramHtml(command.name)}</code>. Usa /help.`,
      };

    if (spec.kind === 'action' && !this.options.actionCommandsEnabled) {
      this.options.logger?.warn('telegram_action_command_disabled', {
        command: spec.name,
        userId,
      });
      return {
        html:
          `⛔ <code>/${spec.name}</code> es una acción y está desactivada ` +
          `(<code>telegram.action_commands_enabled: false</code>).`,
      };
    }

    this.options.logger?.info('telegram_command', { command: spec.name, kind: spec.kind, userId });
    return spec.run({
      args: command.args,
      chatId: String(message.chatId),
      userId,
      actor: `telegram:${userId}${message.fromUsername ? `:${message.fromUsername}` : ''}`,
    });
  }

  parse(text: string): ParsedTelegramCommand {
    const [rawCommand = '', ...args] = text.trim().split(/\s+/);
    const name = rawCommand.replace(/^\/+/, '').split('@')[0].toLowerCase();
    return { name: name as ParsedTelegramCommand['name'], args, raw: text };
  }

  /**
   * Entries for Telegram's command menu (`setMyCommands`), built from the registry so the
   * menu always matches what the bot answers: /help first, then the queries, and the actions
   * only when `telegram.action_commands_enabled` is on. Descriptions follow the Bot API
   * limits (command 1-32 chars of a-z0-9_, description 1-256 chars).
   */
  menuCommands(): { command: string; description: string }[] {
    const specs = [...this.commands.values()].filter(
      (spec) =>
        spec.name !== 'help' &&
        /^[a-z0-9_]{1,32}$/.test(spec.name) &&
        (spec.kind === 'query' || this.options.actionCommandsEnabled === true),
    );
    const describe = (spec: TelegramCommandSpec): string => {
      const text = `${spec.summary}${spec.usage ? ` ${spec.usage}` : ''}`.trim() || spec.name;
      return text.length > 256 ? `${text.slice(0, 255)}…` : text;
    };
    return [
      { command: 'help', description: 'lista de comandos' },
      ...specs
        .filter((spec) => spec.kind === 'query')
        .map((spec) => ({ command: spec.name, description: describe(spec) })),
      ...specs
        .filter((spec) => spec.kind === 'action')
        .map((spec) => ({
          command: spec.name,
          description: `(acción) ${describe(spec)}`.slice(0, 256),
        })),
    ];
  }

  /** /help, generated from the registry: queries first, then actions (marked). */
  help(): TelegramCommandResponse {
    const specs = [...this.commands.values()];
    const line = (spec: TelegramCommandSpec) =>
      `/${spec.name}${spec.usage ? ` ${escapeTelegramHtml(spec.usage)}` : ''} — ${escapeTelegramHtml(spec.summary)}`;
    const queries = specs.filter((spec) => spec.kind === 'query').map(line);
    const actions = specs
      .filter((spec) => spec.kind === 'action')
      .map(
        (spec) =>
          `${line(spec)} <i>(acción${this.options.actionCommandsEnabled ? '' : ', desactivada'})</i>`,
      );
    return {
      html: [
        '<b>🤖 Comandos</b>',
        '',
        '/help — esta lista',
        ...queries,
        ...(actions.length ? ['', '<b>Acciones</b>', ...actions] : []),
        '',
        'Las consultas son de solo lectura.',
      ].join('\n'),
    };
  }

  private isAuthorized(message: TelegramInboundMessage): boolean {
    if (!message.fromUserId || !this.allowedUserIds.has(String(message.fromUserId))) return false;
    const chatId = String(message.chatId);
    if (this.options.alertsChatId && chatId === String(this.options.alertsChatId)) return true;
    // Private chat with the bot: Telegram sets chat.id = user id.
    return message.chatType === 'private' && chatId === String(message.fromUserId);
  }

  private logUnauthorized(message: TelegramInboundMessage, command: string): void {
    const key = `${message.fromUserId ?? '?'}:${message.chatId}`;
    const now = this.now();
    const last = this.unauthorizedLoggedAt.get(key);
    if (last !== undefined && now - last < UNAUTHORIZED_LOG_EVERY_MS) return;
    this.unauthorizedLoggedAt.set(key, now);
    this.options.logger?.warn('telegram_command_unauthorized', {
      userId: message.fromUserId ?? null,
      username: message.fromUsername ?? null,
      chatId: message.chatId,
      chatType: message.chatType ?? null,
      command: command.slice(0, 32),
    });
  }

  /** `ok`, `notify` (first refusal: tell the user once) or `drop` (silent). */
  private rateLimit(userId: string): 'ok' | 'notify' | 'drop' {
    const now = this.now();
    const recent = (this.recentByUser.get(userId) ?? []).filter((at) => now - at < this.windowMs);
    const last = recent.at(-1);
    const limited =
      (last !== undefined && now - last < this.minIntervalMs) || recent.length >= this.maxPerWindow;
    if (!limited) {
      recent.push(now);
      this.recentByUser.set(userId, recent);
      this.rateLimitNoticeAt.delete(userId);
      return 'ok';
    }
    this.recentByUser.set(userId, recent);
    if (this.rateLimitNoticeAt.has(userId)) return 'drop';
    this.rateLimitNoticeAt.set(userId, now);
    this.options.logger?.warn('telegram_command_rate_limited', { userId });
    return 'notify';
  }
}
