import { BinanceExchange } from '../../infra/adapters/BinanceAdapter';
import { TelegramService } from '../../infra/adapters/TelegramAdapter';
import { NinjaConfigManager } from '../../infra/config/ConfigLoader';
import { FsLogger } from '../../infra/logging/FsLogger';
import { FsStateStore } from '../../infra/logging/FsStateStore';
import type { Notifier } from '../ports/Notifier';

class TelegramNotifier implements Notifier {
  constructor(private readonly logger: { error(message: string, context?: unknown): void }) {}

  async sendMessage(message: string): Promise<void> {
    try {
      await TelegramService.sendAlert(message);
    } catch (error) {
      this.logger.error('telegram_notification_failed', { error: String(error) });
    }
  }

  async sendAlert(title: string, body: string): Promise<void> {
    await this.sendMessage(`⚠️ ${title}\n${body}`);
  }
}

/**
 * Historical state file name. Kept unchanged so existing per-symbol state
 * (data/state_PROD_AEGIS_STATE_JSON_<SYMBOL>.json) keeps loading after restart.
 */
const STATE_FILE_NAME = 'aegis_state.json';

export function createApplicationInfrastructure() {
  const logger = new FsLogger();
  return {
    logger,
    exchange: new BinanceExchange(logger),
    stateStore: new FsStateStore(STATE_FILE_NAME),
    notifier: new TelegramNotifier(logger),
    configManager: new NinjaConfigManager(),
  };
}

export type ApplicationInfrastructure = ReturnType<typeof createApplicationInfrastructure>;
