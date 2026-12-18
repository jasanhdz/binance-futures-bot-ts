import { type AccountMessageInput, formatAccountMessage } from './StatusMessageFormatter';
import {
  type TelegramCommandHandlerDeps,
  type TelegramCommandHandlersPort,
} from './TelegramCommandTypes';

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatUsd(value?: number): string {
  if (!finiteNumber(value)) return 'N/D';
  return value >= 0 ? `$${value.toFixed(2)} USDT` : `-$${Math.abs(value).toFixed(2)} USDT`;
}

function boolText(value?: boolean): string {
  return value ? 'Sí' : 'No';
}

/** Read-only commands: none of them changes state or reaches a signed mutation. */
export class TelegramCommandHandlers implements TelegramCommandHandlersPort {
  constructor(private readonly deps: TelegramCommandHandlerDeps) {}

  handleHelp(): string {
    return (
      `🤖 **TELEGRAM COMMANDS**\n\n` +
      `🧭 /help - Mostrar comandos\n` +
      `📡 /status - Estado del bot y de las carteras\n` +
      `💰 /account - Cuenta y balances\n` +
      `⚙️ /config - Configuración efectiva\n\n` +
      `🔒 Todos los comandos son **solo lectura**.`
    );
  }

  async handleStatus(): Promise<string> {
    const runtime = this.deps.getRuntimeSnapshot?.() ?? {};
    const portfolios = Object.entries(runtime.portfolioStrategies ?? {}).map(([name, snapshot]) => {
      const day = typeof snapshot.lastProcessedDay === 'string' ? snapshot.lastProcessedDay : '—';
      const disabled =
        typeof snapshot.disabledReason === 'string' ? ` · ⚠️ ${snapshot.disabledReason}` : '';
      return `• ${name}: último día **${day}**${disabled}`;
    });
    return (
      `📡 **Status**\n\n` +
      `🤖 Bot: **online**\n` +
      `💓 Running: **${boolText(runtime.isRunning)}**\n` +
      `🌐 Entorno: **${this.deps.config.environment.toUpperCase()}** · modo **${this.deps.config.mode.toUpperCase()}**\n` +
      (portfolios.length ? `📊 Carteras:\n${portfolios.join('\n')}` : '📊 Sin carteras activas')
    );
  }

  async handleAccount(): Promise<string> {
    const account = await this.readAccount();
    return (
      `${formatAccountMessage(account)}\n` +
      `📈 Unrealized PnL: **${formatUsd(account.unrealizedPnlTotal)}**`
    );
  }

  async handleConfig(): Promise<string> {
    const { config } = this.deps;
    const strategies = config.strategies
      .map((strategy) => `• ${strategy.name}: **${strategy.mode}**`)
      .join('\n');
    return (
      `⚙️ **Configuración**\n` +
      `🌐 Entorno: **${config.environment}** · modo: **${config.mode}**\n` +
      `📄 Config: **${config.configPath}** (sha256 ${config.configHash.slice(0, 12)})\n` +
      `🎯 Estrategias:\n${strategies}`
    );
  }

  private async readAccount(): Promise<AccountMessageInput & { unrealizedPnlTotal?: number }> {
    const { exchange } = this.deps;
    const snapshot =
      typeof exchange.getUSDTAccountSnapshot === 'function'
        ? await exchange.getUSDTAccountSnapshot().catch((error) => {
            this.deps.logger?.warn('telegram_account_snapshot_failed', { error: String(error) });
            return undefined;
          })
        : undefined;
    const wallet = snapshot?.walletBalance ?? (await this.safeWalletBalance());
    return {
      walletBalance: wallet,
      equityTotal: snapshot?.equityTotal,
      availableBalance: snapshot?.availableBalance,
      unrealizedPnlTotal: snapshot?.unrealizedPnlTotal,
    };
  }

  private async safeWalletBalance(): Promise<number | undefined> {
    try {
      return await this.deps.exchange.getUSDTBalance();
    } catch (error) {
      this.deps.logger?.warn('telegram_wallet_balance_failed', { error: String(error) });
      return undefined;
    }
  }
}
