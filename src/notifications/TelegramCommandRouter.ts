import {
  type ParsedTelegramCommand,
  type TelegramCommandHandlersPort,
  type TelegramCommandName,
  type TelegramCommandResponse,
  type TelegramCommandRouterOptions,
  type TelegramInboundMessage,
} from './TelegramCommandTypes';

const KNOWN_COMMANDS: TelegramCommandName[] = [
  'help',
  'status',
  'account',
  'positions',
  'trade',
  'trades',
  'config',
  'risk',
  'brackets',
  'reset_risk',
];

export class TelegramCommandRouter {
  private readonly lastCommandAtByChat = new Map<string, number>();
  private readonly allowedChatIds: Set<string>;
  private readonly allowedUserIds: Set<string>;
  private readonly rateLimitMs: number;
  private readonly now: () => number;

  constructor(
    private readonly handlers: TelegramCommandHandlersPort,
    options: TelegramCommandRouterOptions,
  ) {
    this.allowedChatIds = new Set(options.allowedChatIds.map(String));
    this.allowedUserIds = new Set((options.allowedUserIds ?? []).map(String));
    this.rateLimitMs = options.rateLimitMs ?? 2000;
    this.now = options.now ?? Date.now;
  }

  async handleMessage(
    message: TelegramInboundMessage,
  ): Promise<TelegramCommandResponse | undefined> {
    if (!message.text || !message.text.trim().startsWith('/')) return undefined;

    if (this.allowedChatIds.size === 0) {
      return undefined;
    }

    if (!this.allowedChatIds.has(String(message.chatId))) {
      return 'Unauthorized.';
    }

    const command = this.parse(message.text);
    const now = this.now();
    const last = this.lastCommandAtByChat.get(String(message.chatId));
    if (last !== undefined && now - last < this.rateLimitMs) {
      return 'Espera un momento antes de enviar otro comando.';
    }
    this.lastCommandAtByChat.set(String(message.chatId), now);

    switch (command.name) {
      case 'help':
        return this.handlers.handleHelp();
      case 'status':
        return this.handlers.handleStatus();
      case 'account':
        return this.handlers.handleAccount();
      case 'positions':
        return this.handlers.handlePositions();
      case 'trade':
        return this.handlers.handleTrade(command.args[0]);
      case 'trades':
        return this.handlers.handleTrades();
      case 'config':
        return this.handlers.handleConfig();
      case 'risk':
        return this.handlers.handleRisk();
      case 'brackets':
        return this.handlers.handleBrackets();
      case 'reset_risk':
        // State-changing: the sender must be an explicitly allowed user, not just in the chat.
        if (!message.fromUserId || !this.allowedUserIds.has(String(message.fromUserId)))
          return 'Unauthorized: /reset_risk requires your user id in TELEGRAM_ALLOWED_USER_IDS.';
        return this.handlers.handleResetRisk(
          command.args.join(' '),
          `telegram:${message.fromUserId}${message.fromUsername ? `:${message.fromUsername}` : ''}`,
        );
      default:
        return this.handlers.handleHelp();
    }
  }

  parse(text: string): ParsedTelegramCommand {
    const [rawCommand = '', ...args] = text.trim().split(/\s+/);
    const commandToken = rawCommand.replace(/^\/+/, '').split('@')[0].toLowerCase();
    const name = KNOWN_COMMANDS.includes(commandToken as TelegramCommandName)
      ? (commandToken as TelegramCommandName)
      : 'unknown';
    return { name, args, raw: text };
  }
}
