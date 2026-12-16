import { TelegramService } from '../../infra/adapters/TelegramAdapter';
import { CONFIG } from '../../infra/config/environment';
import { TelegramBotCommandListener } from '../../infra/telegram/TelegramBotCommandListener';
import { TelegramCommandHandlers } from '../telegram/TelegramCommandHandlers';
import { TelegramCommandRouter } from '../telegram/TelegramCommandRouter';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import type { composeStrategyRuntime } from './StrategyComposition';

type StrategyRuntimeComposition = ReturnType<typeof composeStrategyRuntime>;

export function createCommandListener(
  infrastructure: ApplicationInfrastructure,
  runtime: StrategyRuntimeComposition,
): TelegramBotCommandListener | null {
  if (!CONFIG.TELEGRAM_COMMANDS_ENABLED) return null;
  if (CONFIG.TELEGRAM_ALLOWED_CHAT_IDS.length === 0) {
    infrastructure.logger.warn('telegram_commands_disabled_no_allowed_chats', {});
    return null;
  }

  const { exchange, stateStore: state, configManager, logger } = infrastructure;
  const { service: tradingService, config: tradingConfig } = runtime;

  return new TelegramBotCommandListener({
    token: TelegramService.getAlertBotToken(),
    logger,
    router: new TelegramCommandRouter(
      new TelegramCommandHandlers({
        exchange,
        state,
        configManager,
        logger,
        tradingMode: tradingConfig.tradingMode || CONFIG.TRADING_MODE,
        getRuntimeSnapshot: () => tradingService.getRuntimeSnapshot(),
        getActiveSymbols: () => tradingConfig.symbols,
      }),
      {
        allowedChatIds: CONFIG.TELEGRAM_ALLOWED_CHAT_IDS,
        allowedUserIds: CONFIG.TELEGRAM_ALLOWED_USER_IDS,
      },
    ),
  });
}
