import { decisionBlackBoxSettings } from '../config/views';
/**
 * `node dist/main.js --check`: builds the whole trading runtime from the real
 * config with an offline exchange (every call throws) and in-memory state, so
 * wiring and config mistakes surface without touching Binance, Telegram, the
 * net-loss ledger or the durable journals.
 */
import type { Exchange } from '../exchange/Exchange';
import type { Logger } from '../observability/Logger';
import type { StateStore } from '../persistence/StateStore';
import type { BotState } from '../shared/types';
import { TradingSettings } from '../config/TradingSettings';
import { DurableEntryCoordinator } from '../execution/DurableEntryCoordinator';
import { DurableStopCoordinator } from '../execution/DurableStopCoordinator';
import { DurableCloseCoordinator } from '../execution/DurableCloseCoordinator';
import { InMemoryExecutionJournal } from '../execution/ExecutionJournal';
import type { AppContext } from './AppContext';
import { formatStartupBanner, startupBannerFields } from './StartupBanner';
import { composeTradingRuntime } from './TradingComposition';
import { planLayoutMigration } from '../persistence/migrations/LayoutMigrationRunner';

function offlineExchange(): Exchange {
  return new Proxy({} as Exchange, {
    get(_target, property) {
      if (property === 'then') return undefined;
      // Subscribing to account events is wiring, not exchange access.
      if (property === 'onAccountEvent') return () => () => undefined;
      return () => {
        throw new Error(`OFFLINE_CHECK: exchange.${String(property)} is not available`);
      };
    },
  });
}

function memoryState(): StateStore {
  const stores = new Map<string, StateStore>();
  const make = (): StateStore => {
    let state = { mode: 'IDLE' } as BotState;
    return {
      get: () => state,
      set: (patch) => (state = { ...state, ...patch }),
      reset: () => (state = { mode: 'IDLE' } as BotState),
      flush: async () => undefined,
      forSymbol: (symbol) => stores.get(symbol) ?? stores.set(symbol, make()).get(symbol)!,
    };
  };
  return make();
}

const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Read-only look at the persisted layout (the real start migrates it automatically). */
export function layoutSummary(ctx: Pick<AppContext, 'paths'>): string {
  const plan = planLayoutMigration(ctx.paths);
  const actions = plan.migrations.reduce((sum, m) => sum + m.actions.length, 0);
  if (plan.conflicts.length)
    return (
      `WARNING: state layout has ${plan.conflicts.length} conflict(s) - the bot will refuse ` +
      'to start; see npm run ops:migrate-state'
    );
  if (!plan.pending) return `State layout: v${plan.currentVersion} (current)`;
  if (actions === 0)
    return `State layout: v${plan.currentVersion} -> v${plan.targetVersion} (no legacy files; marker written at start)`;
  return (
    `State layout: v${plan.currentVersion} -> v${plan.targetVersion}, ${actions} file action(s) ` +
    'applied automatically at start (dry run: npm run ops:migrate-state)'
  );
}

/** One line on the inbound Telegram commands (`telegram.commands_enabled`). */
export function telegramCommandsSummary(ctx: Pick<AppContext, 'config' | 'secrets'>): string {
  const telegram = ctx.config.telegram;
  if (!telegram.commands_enabled) return 'Telegram commands: off';
  const users = ctx.secrets.telegram.allowedUserIds.length;
  return (
    `Telegram commands: queries on (${users} allowed user id(s)` +
    `${users === 0 ? ' - WARNING: none, every command is ignored' : ''}), ` +
    `actions (/reset_risk) ${telegram.action_commands_enabled ? 'ON' : 'off'}`
  );
}

export function runStartupCheck(ctx: AppContext): string {
  const { config } = ctx;
  const exchange = offlineExchange();
  const scope = { account: 'offline-check', environment: config.bot.environment };
  const settings = new TradingSettings(config, {
    codeCommitSha: ctx.build.commit,
    configHash: ctx.loaded.hash,
  });
  const trading = composeTradingRuntime(
    {
      exchange,
      logger: silentLogger,
      state: memoryState(),
      notifier: {
        sendMessage: async () => undefined,
        sendAlert: async () => undefined,
        send: async () => undefined,
      },
      settings,
      entryCoordinator: new DurableEntryCoordinator({
        scope,
        journal: () => new InMemoryExecutionJournal(),
        lookup: async () => null,
        confirmHandoff: async () => false,
      }),
      stopCoordinator: new DurableStopCoordinator({
        scope,
        exchange,
        journal: () => new InMemoryExecutionJournal(),
      }),
      closeCoordinator: new DurableCloseCoordinator({
        scope,
        exchange,
        journal: () => new InMemoryExecutionJournal(),
      }),
    },
    {
      symbols: [...config.universe.symbols],
      paths: ctx.paths,
      snapshotResyncSpacingMs: config.market_data.snapshot_resync_spacing_ms,
      bookMaxLevelsPerSide: config.market_data.book_max_levels_per_side,
      tickIntervalMs: config.runtime.tick_interval_ms,
      adoptionScanIntervalMs: config.runtime.adoption_scan_interval_ms,
      supervisionConcurrency: config.runtime.supervision_concurrency,
      tradingMode: config.runtime.trade_history_label,
      decisionBlackBox: decisionBlackBoxSettings(config),
    },
  );
  const limits = trading.risk.limits();
  return [
    formatStartupBanner(startupBannerFields(ctx)),
    `Supervision: every ${config.runtime.tick_interval_ms} ms, ` +
      `${config.runtime.supervision_concurrency} symbols in parallel, ` +
      `adoption scan every ${config.runtime.adoption_scan_interval_ms} ms`,
    `Sizing: ${(limits.perTradePct * 100).toFixed(2)}% of equity at the stop ` +
      `(fees ${limits.feeReserveBps} bps + stop stress ${limits.stopStressBps} bps), ` +
      `leverage <= ${limits.maxLeverage}x`,
    layoutSummary(ctx),
    telegramCommandsSummary(ctx),
    ...(ctx.loaded.warnings ?? []).map(
      (warning) => `WARNING: ${warning} - the bot will refuse to start until it is set`,
    ),
    'OK: runtime composed offline (no network, no journals, no ledger opened)',
  ].join('\n');
}
