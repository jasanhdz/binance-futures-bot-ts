/**
 * Registry entries of the account commands answered by `TelegramCommandHandlers`
 * (/account: exchange REST summary; /config: effective config) and of the one action,
 * /reset_risk. Kept apart from the portfolio queries so either list can change without
 * touching the router.
 */
import type { TelegramCommandHandlersPort, TelegramCommandSpec } from './TelegramCommandTypes';

export function accountCommandSpecs(
  handlers: Pick<TelegramCommandHandlersPort, 'handleAccount' | 'handleConfig'>,
): TelegramCommandSpec[] {
  return [
    {
      name: 'account',
      kind: 'query',
      summary: 'cuenta y balances',
      run: () => handlers.handleAccount(),
    },
    {
      name: 'config',
      kind: 'query',
      summary: 'configuración efectiva',
      run: () => handlers.handleConfig(),
    },
  ];
}

/**
 * /reset_risk: clears the trend-ensemble live kill-switch latch, like
 * `npm run risk:reset -- --trend` (action; `telegram.action_commands_enabled`).
 */
export function resetRiskCommandSpec(
  handlers: Pick<TelegramCommandHandlersPort, 'handleResetRisk'>,
): TelegramCommandSpec {
  return {
    name: 'reset_risk',
    kind: 'action',
    usage: '<motivo>',
    summary: 'libera el kill switch de trend-ensemble live',
    run: ({ args, actor }) => handlers.handleResetRisk(args.join(' '), actor),
  };
}
