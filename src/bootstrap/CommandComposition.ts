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
import { runTrendRiskReset } from '../risk/RiskResetCli';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import type { HealthComposition } from './HealthComposition';
import { displayConfigPath } from '../config/loadConfig';
import {
  comboTrendFundingSettings,
  fundingXsSettings,
  trendEnsembleSettings,
} from '../config/views';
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
  const { ctx, exchange, logger, telegram } = infrastructure;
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
  const { runtime: botRuntime } = runtime;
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
    logger,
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
    // Same latch and semantics as `npm run risk:reset -- --trend` (the micro-burst
    // net-loss ledger was retired, docs/decisions/0009-archive-micro-burst.md).
    resetRisk: (reason, actor) => {
      const outcome = runTrendRiskReset({ dataDir, reason, actor, statusOnly: false });
      return outcome.action === 'RESET'
        ? 'Kill switch de trend-ensemble live liberado; la cartera retoma en su próximo ciclo.'
        : 'Trend-ensemble live no estaba detenido; nada que liberar.';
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
