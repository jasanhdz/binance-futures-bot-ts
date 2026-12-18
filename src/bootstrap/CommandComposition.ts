import {
  FileTelegramOffsetStore,
  TelegramBotCommandListener,
} from '../notifications/TelegramBotCommandListener';
import { TelegramCommandHandlers } from '../notifications/TelegramCommandHandlers';
import { TelegramCommandRouter } from '../notifications/TelegramCommandRouter';
import {
  accountCommandSpecs,
  resetRiskCommandSpec,
} from '../notifications/AccountTelegramCommands';
import {
  comboPortfolioView,
  paperPortfolioView,
  type PortfolioQueryResult,
} from '../notifications/PortfolioQueryView';
import type { PortfolioSummaryKind } from '../notifications/PortfolioSummaryMessage';
import {
  queryCommandSpecs,
  type ReadinessView,
  type TelegramQuerySources,
} from '../notifications/TelegramQueryCommands';
import {
  readServerMonitorStatus,
  resolveServerMonitorStateFile,
} from '../observability/ServerMonitorStatus';
import { telegramCommandsStatePath } from '../persistence/StateLayout';
import {
  ComboStore,
  comboTrendFundingDir,
} from '../strategies/combo-trend-funding/application/ComboTrendFundingShadow';
import { fundingXsDir } from '../strategies/funding-xs/application/FundingXsShadow';
import { PaperPortfolioStore } from '../strategies/portfolio/application/PaperPortfolioStore';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import type { HealthComposition } from './HealthComposition';
import type { composeStrategyRuntime } from './StrategyComposition';
import { trendEnsembleDir } from './TrendEnsembleComposition';

type StrategyRuntimeComposition = ReturnType<typeof composeStrategyRuntime>;

/** Reads one portfolio's store; a missing/unreadable store becomes a short Spanish reason. */
export function loadPortfolio(kind: PortfolioSummaryKind, dataDir: string): PortfolioQueryResult {
  try {
    if (kind === 'combo') {
      const store = new ComboStore(comboTrendFundingDir(dataDir));
      const state = store.loadState();
      if (!state)
        return { kind, unavailable: 'Sin datos todavía (aún no ha procesado su primer día).' };
      return { kind, view: comboPortfolioView(state, store.loadDays(state)) };
    }
    const store = new PaperPortfolioStore(
      kind === 'trend' ? trendEnsembleDir(dataDir) : fundingXsDir(dataDir),
    );
    const state = store.loadState();
    if (!state)
      return { kind, unavailable: 'Sin datos todavía (aún no ha procesado su primer día).' };
    return { kind, view: paperPortfolioView(kind, state, store.loadDays(state)) };
  } catch (error) {
    return { kind, unavailable: `Estado ilegible: ${String(error).slice(0, 200)}` };
  }
}

/**
 * Inbound Telegram commands on the alerts bot (`telegram.commands_enabled`): only senders in
 * TELEGRAM_ALLOWED_USER_IDS, in a private chat or in TELEGRAM_CHAT_ID. Queries are read-only
 * (paper stores, /ready, the AlertMonitor and the server monitor's state file); /reset_risk
 * is an action and also needs `telegram.action_commands_enabled`.
 */
export function createCommandListener(
  infrastructure: ApplicationInfrastructure,
  runtime: StrategyRuntimeComposition,
  health: Pick<HealthComposition, 'readiness' | 'monitor'>,
): TelegramBotCommandListener | null {
  const { ctx, exchange, stateStore: state, settings, logger, telegram } = infrastructure;
  const { config } = ctx;
  if (!config.telegram.commands_enabled) return null;
  if (!telegram) {
    logger.warn('telegram_commands_disabled_telegram_unavailable', {});
    return null;
  }
  const allowedUserIds = [...ctx.secrets.telegram.allowedUserIds];
  if (allowedUserIds.length === 0)
    logger.warn('telegram_commands_no_allowed_users', {
      hint: 'set TELEGRAM_ALLOWED_USER_IDS; every command is ignored until then',
    });
  const { runtime: botRuntime, config: tradingConfig, microNetLossLedger } = runtime;
  const dataDir = ctx.paths.dataDir;
  const serverMonitorFile = resolveServerMonitorStateFile(
    config.telegram.server_monitor_state_file,
  );

  const enabledPortfolios: PortfolioSummaryKind[] = [
    ...(runtime.trendEnsemble ? (['trend'] as const) : []),
    ...(runtime.fundingXs ? (['funding'] as const) : []),
    ...(runtime.comboTrendFunding ? (['combo'] as const) : []),
  ];
  const strategyModes = [
    ['trend-ensemble', runtime.trendEnsemble?.mode],
    ['funding-xs', runtime.fundingXs?.mode],
    ['combo', runtime.comboTrendFunding?.mode],
  ] as const;

  const sources: TelegramQuerySources = {
    status: async () => {
      const progress = botRuntime.getRuntimeProgress();
      return {
        environment: config.bot.environment,
        mode: config.bot.mode,
        version: ctx.build.label,
        startedAtMs: progress.startedAtMs,
        runtimeStatus: progress.status,
        ready: null,
        strategies: strategyModes
          .filter(([, mode]) => mode !== undefined)
          .map(([name, mode]) => ({ name, mode: String(mode) })),
      };
    },
    readiness: async (): Promise<ReadinessView> => {
      const body = (await health.readiness()).body as {
        ready?: boolean;
        checks?: { name: string; ok: boolean; reason?: string }[];
      };
      return { ready: body.ready === true, checks: body.checks ?? [] };
    },
    portfolios: () => enabledPortfolios.map((kind) => loadPortfolio(kind, dataDir)),
    botAlerts: () => (config.alerts.enabled ? health.monitor.activeAlerts() : []),
    serverMonitor: () => readServerMonitorStatus(serverMonitorFile),
  };

  const handlers = new TelegramCommandHandlers({
    exchange,
    state,
    settings,
    logger,
    tradingMode: tradingConfig.tradingMode ?? config.runtime.trade_history_label,
    getRuntimeSnapshot: () => botRuntime.getRuntimeSnapshot(),
    getActiveSymbols: () => tradingConfig.symbols,
    resetRisk: (reason, actor) => {
      // Operator reset also lifts per-symbol blocks left by protective-stop failures
      // (stored in the ledger, same mechanism as `npm run risk:reset`).
      const unblocked = runtime.trading.clearSymbolEntryBlocks(actor, reason);
      const suffix = unblocked.length ? ` Símbolos desbloqueados: ${unblocked.join(', ')}.` : '';
      if (!microNetLossLedger) return `Sin ledger de pérdidas activo.${suffix}`;
      const result = microNetLossLedger.resetLossHalt({ reason, actor });
      return (
        (result.cleared
          ? 'Halt por pérdidas consecutivas liberado.'
          : 'No había halt activo; nada que liberar.') + suffix
      );
    },
  });

  logger.info('telegram_commands_enabled', {
    allowedUsers: allowedUserIds.length,
    actionCommandsEnabled: config.telegram.action_commands_enabled,
    portfolios: enabledPortfolios,
    serverMonitorStateFile: serverMonitorFile ?? null,
  });

  return new TelegramBotCommandListener({
    token: telegram.botToken,
    client: telegram,
    logger,
    offsetStore: new FileTelegramOffsetStore(telegramCommandsStatePath(dataDir), logger),
    // Private chat id = user id: only the allowed users see the command menu.
    menuChatIds: allowedUserIds.map(String),
    router: new TelegramCommandRouter(
      [
        ...queryCommandSpecs(sources),
        ...accountCommandSpecs(handlers),
        resetRiskCommandSpec(handlers),
      ],
      {
        allowedUserIds,
        alertsChatId: ctx.secrets.telegram.chatId || undefined,
        actionCommandsEnabled: config.telegram.action_commands_enabled,
        logger,
      },
    ),
  });
}
