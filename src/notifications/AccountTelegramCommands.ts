/**
 * Registry entries of the account/position commands answered by `TelegramCommandHandlers`
 * (exchange reads: /account, /positions, /trade, /trades, /config, /risk, /brackets) and of
 * the one action, /reset_risk. Kept apart from the portfolio queries so either list can
 * change without touching the router.
 */
import type { TelegramCommandHandlersPort, TelegramCommandSpec } from './TelegramCommandTypes';

export function accountCommandSpecs(
  handlers: Omit<TelegramCommandHandlersPort, 'handleHelp' | 'handleStatus' | 'handleResetRisk'>,
): TelegramCommandSpec[] {
  return [
    {
      name: 'account',
      kind: 'query',
      summary: 'cuenta y balances',
      run: () => handlers.handleAccount(),
    },
    {
      name: 'positions',
      kind: 'query',
      summary: 'posiciones abiertas',
      run: () => handlers.handlePositions(),
    },
    {
      name: 'trade',
      kind: 'query',
      usage: '<SÍMBOLO>',
      summary: 'detalle de una operación activa',
      run: ({ args }) => handlers.handleTrade(args[0]),
    },
    {
      name: 'trades',
      kind: 'query',
      summary: 'resumen de operaciones activas',
      run: () => handlers.handleTrades(),
    },
    {
      name: 'config',
      kind: 'query',
      summary: 'configuración efectiva',
      run: () => handlers.handleConfig(),
    },
    { name: 'risk', kind: 'query', summary: 'riesgo y límites', run: () => handlers.handleRisk() },
    {
      name: 'brackets',
      kind: 'query',
      summary: 'estado de SL/TP',
      run: () => handlers.handleBrackets(),
    },
  ];
}

/** /reset_risk: clears the consecutive-loss halt (action; `telegram.action_commands_enabled`). */
export function resetRiskCommandSpec(
  handlers: Pick<TelegramCommandHandlersPort, 'handleResetRisk'>,
): TelegramCommandSpec {
  return {
    name: 'reset_risk',
    kind: 'action',
    usage: '<motivo>',
    summary: 'libera el halt por pérdidas consecutivas',
    run: ({ args, actor }) => handlers.handleResetRisk(args.join(' '), actor),
  };
}
