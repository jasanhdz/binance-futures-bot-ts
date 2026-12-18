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

/**
 * Account commands (/account, /config: read-only, never a signed mutation) and the one
 * action, /reset_risk (trend-ensemble live kill switch; gated by the router).
 */
export class TelegramCommandHandlers implements TelegramCommandHandlersPort {
  constructor(private readonly deps: TelegramCommandHandlerDeps) {}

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

  async handleResetRisk(reason: string, actor: string): Promise<string> {
    if (!this.deps.resetRisk) return '♻️ Reset no disponible en este proceso.';
    if (!reason.trim()) return '♻️ Uso: /reset_risk <motivo>';
    try {
      const result = this.deps.resetRisk(reason.trim(), actor);
      this.deps.logger?.warn('telegram_risk_reset', { actor, reason: reason.trim(), result });
      return `♻️ ${result}`;
    } catch (error) {
      this.deps.logger?.warn('telegram_risk_reset_failed', { actor, error: String(error) });
      return `♻️ Reset falló: ${String(error)}`;
    }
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
