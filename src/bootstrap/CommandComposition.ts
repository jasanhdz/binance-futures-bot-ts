import { TelegramBotCommandListener } from '../notifications/TelegramBotCommandListener';
import { TelegramCommandHandlers } from '../notifications/TelegramCommandHandlers';
import { TelegramCommandRouter } from '../notifications/TelegramCommandRouter';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import type { composeStrategyRuntime } from './StrategyComposition';

type StrategyRuntimeComposition = ReturnType<typeof composeStrategyRuntime>;

/**
 * Inbound Telegram commands (`telegram.commands_enabled`). Only TELEGRAM_CHAT_ID may talk
 * to the bot; /reset_risk additionally requires the sender in TELEGRAM_ALLOWED_USER_IDS.
 */
export function createCommandListener(
  infrastructure: ApplicationInfrastructure,
  runtime: StrategyRuntimeComposition,
): TelegramBotCommandListener | null {
  const { ctx, exchange, stateStore: state, settings, logger, telegram } = infrastructure;
  if (!ctx.config.telegram.commands_enabled) return null;
  if (!telegram) {
    logger.warn('telegram_commands_disabled_telegram_unavailable', {});
    return null;
  }
  const { runtime: botRuntime, config: tradingConfig, microNetLossLedger } = runtime;

  return new TelegramBotCommandListener({
    token: telegram.botToken,
    client: telegram,
    logger,
    router: new TelegramCommandRouter(
      new TelegramCommandHandlers({
        exchange,
        state,
        settings,
        logger,
        tradingMode: tradingConfig.tradingMode ?? ctx.config.runtime.trade_history_label,
        getRuntimeSnapshot: () => botRuntime.getRuntimeSnapshot(),
        getActiveSymbols: () => tradingConfig.symbols,
        resetRisk: (reason, actor) => {
          // Operator reset also lifts per-symbol blocks left by protective-stop failures
          // (stored in the ledger, same mechanism as `npm run risk:reset`).
          const unblocked = runtime.trading.clearSymbolEntryBlocks(actor, reason);
          const suffix = unblocked.length
            ? ` Símbolos desbloqueados: ${unblocked.join(', ')}.`
            : '';
          if (!microNetLossLedger) return `Sin ledger de pérdidas activo.${suffix}`;
          const result = microNetLossLedger.resetLossHalt({ reason, actor });
          return (
            (result.cleared
              ? 'Halt por pérdidas consecutivas liberado.'
              : 'No había halt activo; nada que liberar.') + suffix
          );
        },
      }),
      {
        allowedChatIds: [ctx.secrets.telegram.chatId].filter(Boolean),
        allowedUserIds: [...ctx.secrets.telegram.allowedUserIds],
      },
    ),
  });
}
