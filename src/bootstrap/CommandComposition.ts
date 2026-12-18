import { TelegramBotCommandListener } from '../notifications/TelegramBotCommandListener';
import { TelegramCommandHandlers } from '../notifications/TelegramCommandHandlers';
import { TelegramCommandRouter } from '../notifications/TelegramCommandRouter';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import { displayConfigPath } from '../config/loadConfig';
import {
  comboTrendFundingSettings,
  fundingXsSettings,
  trendEnsembleSettings,
} from '../config/views';
import type { composeStrategyRuntime } from './StrategyComposition';

type StrategyRuntimeComposition = ReturnType<typeof composeStrategyRuntime>;

/**
 * Inbound read-only Telegram commands (`telegram.commands_enabled`). Only TELEGRAM_CHAT_ID
 * may talk to the bot.
 */
export function createCommandListener(
  infrastructure: ApplicationInfrastructure,
  runtime: StrategyRuntimeComposition,
): TelegramBotCommandListener | null {
  const { ctx, exchange, logger, telegram } = infrastructure;
  if (!ctx.config.telegram.commands_enabled) return null;
  if (!telegram) {
    logger.warn('telegram_commands_disabled_telegram_unavailable', {});
    return null;
  }
  const { config } = ctx;
  return new TelegramBotCommandListener({
    token: telegram.botToken,
    client: telegram,
    logger,
    router: new TelegramCommandRouter(
      new TelegramCommandHandlers({
        exchange,
        logger,
        getRuntimeSnapshot: () => runtime.runtime.getRuntimeSnapshot(),
        config: {
          environment: config.bot.environment,
          mode: config.bot.mode,
          configPath: displayConfigPath(ctx.loaded.path),
          configHash: ctx.loaded.hash,
          strategies: [
            { name: 'trend_ensemble', mode: trendEnsembleSettings(config).mode },
            { name: 'funding_xs', mode: fundingXsSettings(config).mode },
            { name: 'combo_trend_funding', mode: comboTrendFundingSettings(config).mode },
          ],
        },
      }),
      {
        allowedChatIds: [ctx.secrets.telegram.chatId].filter(Boolean),
        allowedUserIds: [...ctx.secrets.telegram.allowedUserIds],
      },
    ),
  });
}
