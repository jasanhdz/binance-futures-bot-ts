/**
 * `node dist/main.js --check`: builds the whole runtime (every enabled portfolio strategy,
 * the trend live executor when configured) from the real config with an offline exchange
 * (every call throws) and no Telegram, so wiring and config mistakes surface without
 * touching Binance, Telegram or the data directory.
 */
import type { Exchange } from '../exchange/Exchange';
import type { Logger } from '../observability/Logger';
import { TelegramChannels } from '../notifications/TelegramChannels';
import type { AppContext } from './AppContext';
import type { ApplicationInfrastructure } from './ApplicationInfrastructure';
import { formatStartupBanner, startupBannerFields } from './StartupBanner';
import { composeStrategyRuntime } from './StrategyComposition';
import { planLayoutMigration } from '../persistence/migrations/LayoutMigrationRunner';

function offlineExchange(): Exchange {
  return new Proxy({} as Exchange, {
    get(_target, property) {
      if (property === 'then') return undefined;
      return () => {
        throw new Error(`OFFLINE_CHECK: exchange.${String(property)} is not available`);
      };
    },
  });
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
  const infrastructure = {
    ctx,
    logger: silentLogger,
    telegram: null,
    telegramChannels: TelegramChannels.disabled(),
    keyless: false,
    exchange: offlineExchange(),
    notifier: { sendAlert: async () => undefined, send: async () => undefined },
  } as unknown as ApplicationInfrastructure;
  const composed = composeStrategyRuntime(infrastructure);
  const portfolios = [composed.trendEnsemble, composed.fundingXs, composed.comboTrendFunding]
    .filter((portfolio) => portfolio !== undefined)
    .map((portfolio) => `${portfolio.name} (${portfolio.mode})`);
  return [
    formatStartupBanner(startupBannerFields(ctx)),
    `Portfolio strategies composed: ${portfolios.length ? portfolios.join(', ') : 'none'}`,
    layoutSummary(ctx),
    telegramCommandsSummary(ctx),
    ...(ctx.loaded.warnings ?? []).map(
      (warning) => `WARNING: ${warning} - the bot will refuse to start until it is set`,
    ),
    'OK: runtime composed offline (no network, no Telegram, data_dir untouched)',
  ].join('\n');
}
