import path from 'node:path';
import { REPO_ROOT } from '../config/secrets';
import type { AppContext } from './AppContext';

export interface StartupBannerFields {
  name: string;
  environment: string;
  mode: string;
  symbols: string[];
  maxTradesPerDay: number;
  dailyLossStopPct: number;
  maxConsecutiveNetLosses: number;
  perTradePct: number;
  maxLeverage: number;
  maxOpenPositions: number;
  configPath: string;
  configHash: string;
  commit: string;
}

export function startupBannerFields(ctx: AppContext): StartupBannerFields {
  const { config } = ctx;
  const relative = path.relative(REPO_ROOT, ctx.loaded.path);
  return {
    name: config.bot.name,
    environment: config.bot.environment,
    mode: config.bot.mode,
    symbols: [...config.universe.symbols],
    maxTradesPerDay: config.risk.max_trades_per_day,
    dailyLossStopPct: config.risk.daily_loss_stop_pct,
    maxConsecutiveNetLosses: config.risk.max_consecutive_losses,
    perTradePct: config.risk.per_trade_pct,
    maxLeverage: config.risk.max_leverage,
    maxOpenPositions: config.risk.max_open_positions,
    configPath: relative.startsWith('..') ? ctx.loaded.path : relative,
    configHash: ctx.loaded.hash,
    commit: ctx.build.label,
  };
}

/** Concise human summary logged on boot and sent to Telegram (if enabled). */
export function formatStartupBanner(fields: StartupBannerFields): string {
  const modeLine =
    fields.mode === 'live'
      ? 'LIVE - real orders enabled'
      : fields.mode === 'shadow'
        ? 'SHADOW - evaluate and record, no orders'
        : 'OFF - no strategy evaluation';
  return [
    `🤖 ${fields.name} starting`,
    `Environment: ${fields.environment.toUpperCase()}`,
    `Mode: ${modeLine}`,
    `Symbols (${fields.symbols.length}): ${fields.symbols.join(', ')}`,
    `Risk: ${(fields.perTradePct * 100).toFixed(2)}% equity per trade, max ${fields.maxLeverage}x, ` +
      `${fields.maxOpenPositions} open position(s), max ${fields.maxTradesPerDay} trades/day, ` +
      `daily loss stop ${(fields.dailyLossStopPct * 100).toFixed(1)}%, halt after ${fields.maxConsecutiveNetLosses} net losses`,
    `Config: ${fields.configPath} (sha256 ${fields.configHash.slice(0, 12)})`,
    `Commit: ${fields.commit}`,
  ].join('\n');
}
