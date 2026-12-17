import { displayConfigPath } from '../config/loadConfig';
import { activeTestnetFaults } from '../config/schema';
import {
  cappedStrategyMode,
  comboTrendFundingSettings,
  fundingXsSettings,
  trendEnsembleSettings,
} from '../config/views';
import {
  COMBO_TREND_FUNDING_V1,
  comboFingerprint,
} from '../strategies/combo-trend-funding/domain/ComboTrendFunding';
import {
  FUNDING_XS_UNIVERSE,
  XS_7D_R1D,
  fundingXsFingerprint,
} from '../strategies/funding-xs/domain/FundingXsDefinition';
import {
  ENS_1D_LS,
  U12,
  candidateFingerprint,
} from '../strategies/trend-ensemble/domain/TrendEnsembleDefinition';
import type { PortfolioSummaryKind } from '../notifications/PortfolioSummaryMessage';
import type { StartupNoticeInput, StartupPortfolioSection } from '../notifications/StartupMessage';
import type { StartupStatus } from '../runtime/StartupReport';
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
  /** Files the config extends (base first), excluding `configPath`; empty for a single file. */
  configExtends?: string[];
  configHash: string;
  commit: string;
  /** Active `testnet_faults` as `key=value` (empty when fault injection is off). */
  testnetFaults?: string[];
  /** Effective micro-burst mode (after the `bot.mode` ceiling) and whether it follows it. */
  microBurst?: { mode: string; followsBotMode: boolean };
  /** Trend-ensemble paper portfolio (effective mode). */
  trendEnsemble?: {
    mode: string;
    candidateId: string;
    definitionHash: string;
    paperEquityUsdt: number;
    symbols: string[];
    frozenUniverse: boolean;
    /** Live book (mode live, testnet only). */
    environment?: string;
    liveCapitalUsdt?: number;
    liveLeverage?: number;
    maxDrawdownPct?: number;
    emergencyStopVolMultiple?: number;
    testRebalanceEveryMs?: number;
  };
  /** Funding-xs paper portfolio (effective mode; shadow only). */
  fundingXs?: {
    mode: string;
    candidateId: string;
    definitionHash: string;
    paperEquityUsdt: number;
    symbols: string[];
    frozenUniverse: boolean;
  };
  /** Pre-registered combination (H6) derived from both paper books. */
  combo?: {
    mode: string;
    definitionId: string;
    definitionHash: string;
    paperEquityUsdt: number;
    startDay: string;
  };
}

export function startupBannerFields(ctx: AppContext): StartupBannerFields {
  const { config } = ctx;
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
    configPath: displayConfigPath(ctx.loaded.path),
    configExtends: (ctx.loaded.files ?? [])
      .filter((file) => file !== ctx.loaded.path)
      .reverse()
      .map(displayConfigPath),
    configHash: ctx.loaded.hash,
    commit: ctx.build.label,
    testnetFaults: activeTestnetFaults(config.testnet_faults).map(
      (key) => `${key}=${config.testnet_faults[key]}`,
    ),
    microBurst: {
      mode: cappedStrategyMode(config.bot.mode, config.strategies.micro_burst.mode),
      followsBotMode: config.strategies.micro_burst.mode === undefined,
    },
    trendEnsemble: (() => {
      const trend = trendEnsembleSettings(config);
      return {
        mode: trend.mode,
        candidateId: ENS_1D_LS.id,
        definitionHash: candidateFingerprint(ENS_1D_LS),
        paperEquityUsdt: trend.paperEquityUsdt,
        symbols: [...trend.symbols],
        frozenUniverse:
          trend.symbols.length === U12.length && U12.every((s) => trend.symbols.includes(s)),
        environment: trend.environment,
        liveCapitalUsdt: trend.live.capitalUsdt,
        liveLeverage: trend.live.leverage,
        maxDrawdownPct: trend.live.maxDrawdownPct,
        emergencyStopVolMultiple: trend.live.emergencyStopVolMultiple,
        testRebalanceEveryMs: trend.live.testRebalanceEveryMs,
      };
    })(),
    fundingXs: (() => {
      const xs = fundingXsSettings(config);
      return {
        mode: xs.mode,
        candidateId: XS_7D_R1D.id,
        definitionHash: fundingXsFingerprint(XS_7D_R1D),
        paperEquityUsdt: xs.paperEquityUsdt,
        symbols: [...xs.symbols],
        frozenUniverse:
          xs.symbols.length === FUNDING_XS_UNIVERSE.length &&
          FUNDING_XS_UNIVERSE.every((s) => xs.symbols.includes(s)),
      };
    })(),
    combo: (() => {
      const combo = comboTrendFundingSettings(config);
      return {
        mode: combo.mode,
        definitionId: COMBO_TREND_FUNDING_V1.id,
        definitionHash: comboFingerprint(COMBO_TREND_FUNDING_V1),
        paperEquityUsdt: combo.paperEquityUsdt,
        startDay: COMBO_TREND_FUNDING_V1.startDay,
      };
    })(),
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
  const faults = fields.testnetFaults ?? [];
  const faultLines = faults.length
    ? [
        `⚠️⚠️ TESTNET FAULT INJECTION ACTIVE ⚠️⚠️`,
        `FAULTS: ${faults.join(', ')}`,
        'Failures below are deliberate (docs/TESTNET_VALIDATION.md). Set testnet_faults to 0 to disable.',
      ]
    : [];
  return [
    ...faultLines,
    `🤖 ${fields.name} starting`,
    `Environment: ${fields.environment.toUpperCase()}`,
    `Mode: ${modeLine}`,
    `Symbols (${fields.symbols.length}): ${fields.symbols.join(', ')}`,
    ...strategyLines(fields),
    `Risk: ${(fields.perTradePct * 100).toFixed(2)}% equity per trade, max ${fields.maxLeverage}x, ` +
      `${fields.maxOpenPositions} open position(s), max ${fields.maxTradesPerDay} trades/day, ` +
      `daily loss stop ${(fields.dailyLossStopPct * 100).toFixed(1)}%, halt after ${fields.maxConsecutiveNetLosses} net losses`,
    `Config: ${fields.configPath}` +
      (fields.configExtends?.length ? ` (extends ${fields.configExtends.join(' -> ')})` : '') +
      ` (sha256 ${fields.configHash.slice(0, 12)})`,
    `Commit: ${fields.commit}`,
    ...(faults.length ? [`⚠️ TESTNET FAULTS ACTIVE: ${faults.join(', ')}`] : []),
  ].join('\n');
}

function strategyLines(fields: StartupBannerFields): string[] {
  const lines: string[] = [];
  if (fields.microBurst)
    lines.push(
      `Strategy micro-burst: ${fields.microBurst.mode.toUpperCase()}` +
        (fields.microBurst.followsBotMode
          ? ' (follows bot.mode)'
          : ' (strategies.micro_burst.mode)'),
    );
  const trend = fields.trendEnsemble;
  if (trend) lines.push(trendLine(trend));
  const xs = fields.fundingXs;
  if (xs)
    lines.push(
      xs.mode === 'off'
        ? 'Strategy funding-xs: OFF'
        : `Strategy funding-xs: SHADOW - paper portfolio ${xs.paperEquityUsdt} USDT, no orders, ` +
            `frozen ${xs.candidateId} ${xs.definitionHash}, ${xs.symbols.length} symbols` +
            (xs.frozenUniverse ? ' (U12)' : ' (SUBSET of U12: not comparable with research)') +
            ', daily after 00:00 UTC',
    );
  const combo = fields.combo;
  if (combo)
    lines.push(
      combo.mode === 'off'
        ? 'Combo trend+funding (H6): OFF'
        : `Combo trend+funding (H6): SHADOW - derived paper portfolio ${combo.paperEquityUsdt} USDT ` +
            `from both paper books, pre-registered ${combo.definitionId} ${combo.definitionHash}, ` +
            `from ${combo.startDay}`,
    );
  return lines;
}

function trendLine(trend: NonNullable<StartupBannerFields['trendEnsemble']>): string {
  const frozen =
    `frozen ${trend.candidateId} ${trend.definitionHash}, ${trend.symbols.length} symbols` +
    (trend.frozenUniverse ? ' (U12)' : ' (SUBSET of U12: not comparable with research)');
  if (trend.mode === 'off') return 'Strategy trend-ensemble: OFF';
  if (trend.mode === 'live')
    return (
      `Strategy trend-ensemble: LIVE (${(trend.environment ?? '?').toUpperCase()}) - real orders for ` +
      `${trend.liveCapitalUsdt} USDT allocated, ISOLATED ${trend.liveLeverage}x, kill switch at ` +
      `${((trend.maxDrawdownPct ?? 0) * 100).toFixed(0)}% drawdown, emergency stops ` +
      (trend.emergencyStopVolMultiple ? `${trend.emergencyStopVolMultiple} daily vols` : 'OFF') +
      `; paper parity book ${trend.paperEquityUsdt} USDT, ${frozen}, ` +
      (trend.testRebalanceEveryMs
        ? `TEST CYCLE every ${trend.testRebalanceEveryMs / 1000}s`
        : 'daily after 00:00 UTC')
    );
  return (
    `Strategy trend-ensemble: SHADOW - paper portfolio ${trend.paperEquityUsdt} USDT, no orders, ` +
    `${frozen}, daily after 00:00 UTC`
  );
}

/** What the composition root knows at boot besides the config (startup notice). */
export interface StartupNoticeContext {
  /** Shadow/off without API keys: public data only, a local paper account for the rest. */
  readonly keyless: boolean;
  /** Time since the previous recorded boot (boot-history.json); undefined = first boot. */
  readonly previousBootAgoMs?: number;
  /** Runtime snapshots of the enabled daily portfolios (`snapshot()`), by kind. */
  readonly portfolios: Partial<Record<PortfolioSummaryKind, Record<string, unknown>>>;
}

/**
 * The startup notice (Telegram, alerts channel) from the same fields as the console banner,
 * plus the runtime status: one message, Spanish, enabled strategies only.
 */
export function startupNoticeInput(
  fields: StartupBannerFields,
  status: StartupStatus,
  context: StartupNoticeContext,
): StartupNoticeInput {
  const portfolios: StartupPortfolioSection[] = [];
  const trend = fields.trendEnsemble;
  if (trend && trend.mode !== 'off')
    portfolios.push({
      kind: 'trend',
      mode: trend.mode,
      definitionId: trend.candidateId,
      paperEquityUsdt: trend.paperEquityUsdt,
      symbols: trend.symbols.length,
      ...portfolioStatus(context.portfolios.trend ?? {}),
      ...(trend.mode === 'live'
        ? {
            live: {
              environment: trend.environment ?? fields.environment,
              capitalUsdt: trend.liveCapitalUsdt ?? Number.NaN,
              leverage: trend.liveLeverage ?? Number.NaN,
              maxDrawdownPct: trend.maxDrawdownPct ?? Number.NaN,
              testRebalanceEveryMs: trend.testRebalanceEveryMs,
            },
          }
        : {}),
    });
  const xs = fields.fundingXs;
  if (xs && xs.mode !== 'off')
    portfolios.push({
      kind: 'funding',
      mode: xs.mode,
      definitionId: xs.candidateId,
      paperEquityUsdt: xs.paperEquityUsdt,
      symbols: xs.symbols.length,
      ...portfolioStatus(context.portfolios.funding ?? {}),
    });
  const combo = fields.combo;
  if (combo && combo.mode !== 'off')
    portfolios.push({
      kind: 'combo',
      mode: combo.mode,
      definitionId: combo.definitionId,
      paperEquityUsdt: combo.paperEquityUsdt,
      startDay: combo.startDay,
      ...portfolioStatus(context.portfolios.combo ?? {}),
    });
  const micro = fields.microBurst;
  return {
    botName: fields.name,
    previousBootAgoMs: context.previousBootAgoMs,
    environment: fields.environment,
    mode: fields.mode,
    commit: fields.commit,
    configPath: fields.configPath,
    configExtends: fields.configExtends ?? [],
    configHash: fields.configHash,
    host: status.identity.hostname,
    testnetFaults: fields.testnetFaults ?? [],
    account: context.keyless ? { keyless: true } : { keyless: false, ...status.account },
    micro:
      micro && micro.mode !== 'off'
        ? {
            mode: micro.mode,
            symbols: fields.symbols,
            perTradePct: fields.perTradePct,
            maxLeverage: fields.maxLeverage,
            maxOpenPositions: fields.maxOpenPositions,
            maxTradesPerDay: fields.maxTradesPerDay,
            dailyLossStopPct: fields.dailyLossStopPct,
            maxConsecutiveNetLosses: fields.maxConsecutiveNetLosses,
          }
        : undefined,
    portfolios,
    positions: status.positions,
  };
}

function portfolioStatus(snapshot: Record<string, unknown>) {
  const num = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const live = snapshot.live as Record<string, unknown> | undefined;
  return {
    equityUsdt: num(snapshot.equity),
    lastProcessedDay: str(snapshot.lastProcessedDay),
    grossExposure: num(snapshot.grossExposure),
    disabledReason: str(snapshot.disabledReason) ?? str(live?.disabledReason),
  };
}
