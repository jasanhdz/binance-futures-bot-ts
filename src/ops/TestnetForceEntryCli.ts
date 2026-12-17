/**
 * `npm run ops:testnet:force-entry -- --config config/testnet-live.yaml \
 *    --symbol BTCUSDT --side LONG --stop-bps 30 [--target-bps 90] [--hold-ms 60000]`
 *
 * Starts the full bot runtime (same composition as `npm start`), sends ONE forced
 * entry through the real live path, lets supervision manage it, closes it after the
 * hold time and shuts down. Refuses unless `bot.environment: testnet` and
 * `bot.mode: live`. Do not run it while the bot is running on the same config: both
 * would share the durable journals (the second process fails on the journal lock).
 * See docs/TESTNET_VALIDATION.md.
 */
import { readFlag } from '../config/loadConfig';
import type { BotConfig } from '../config/schema';
import type { Side } from '../shared/types';
import { defaultMicroBurstConfig } from '../strategies/micro-burst/domain/MicroBurstTypes';
import {
  forcedMinTargetBps,
  forcedStopBounds,
  runForcedEntry,
  type ForcedEntryOptions,
} from './TestnetForceEntry';

export const FORCE_ENTRY_HELP = `Usage: npm run ops:testnet:force-entry -- [options]

Sends ONE synthetic micro-burst entry through the real live path on Binance TESTNET
(risk admission, sizing, durable entry + protective stop), lets the position
supervisor manage it and closes it after --hold-ms through the durable close
coordinator. Refuses unless the config is environment: testnet and mode: live.
Stop the bot (pm2 stop / Ctrl+C) before running it on the same config.

Options:
  --config <path>      YAML config (use config/testnet-live.yaml)
  --env-file <path>    secrets file (default: .env; needs BINANCE_TESTNET_API_KEY/SECRET)
  --symbol <SYMBOL>    universe symbol, e.g. BTCUSDT
  --side <LONG|SHORT>  position side
  --stop-bps <n>       stop distance from the top of book in bps (default guard range ${forcedStopBounds(defaultMicroBurstConfig()).min}-${forcedStopBounds(defaultMicroBurstConfig()).max})
  --target-bps <n>     target distance in bps; raised to the guard minimum if lower
                       (e.g. ${forcedMinTargetBps(30, defaultMicroBurstConfig())} for --stop-bps 30). Only used by the exit policy, no TP order.
  --hold-ms <n>        close after this long if still open (default 60000).
                       Ctrl+C during the hold leaves the position open WITH its stop
                       and shuts down (restart-recovery session).
  --ready-timeout-ms <n>  wait this long for fresh market inputs (default 120000)
  --help               show this help (offline)

Guide: docs/TESTNET_VALIDATION.md. Afterwards: npm run ops:testnet:report -- --config <path>`;

export interface ForceEntryArgs extends ForcedEntryOptions {
  readyTimeoutMs: number;
}

function numberFlag(argv: readonly string[], name: string, fallback?: number): number {
  const raw = readFlag(argv, name);
  if (raw === undefined) {
    if (fallback === undefined) throw new Error(`${name} is required`);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number >= 0`);
  return value;
}

export function parseForceEntryArgs(argv: readonly string[]): ForceEntryArgs {
  const symbol = (readFlag(argv, '--symbol') ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{2,30}$/.test(symbol)) throw new Error('--symbol is required (e.g. BTCUSDT)');
  const side = (readFlag(argv, '--side') ?? '').trim().toUpperCase();
  if (side !== 'LONG' && side !== 'SHORT') throw new Error('--side must be LONG or SHORT');
  const targetRaw = readFlag(argv, '--target-bps');
  return {
    symbol,
    side: side as Side,
    stopBps: numberFlag(argv, '--stop-bps'),
    targetBps: targetRaw === undefined ? undefined : numberFlag(argv, '--target-bps'),
    holdMs: numberFlag(argv, '--hold-ms', 60_000),
    readyTimeoutMs: numberFlag(argv, '--ready-timeout-ms', 120_000),
  };
}

/** The forced entry is a testnet validation tool: never mainnet, never shadow/off. */
export function assertForceEntryAllowed(config: BotConfig, symbol: string): void {
  if (config.bot.environment !== 'testnet')
    throw new Error(
      `REFUSED: bot.environment is "${config.bot.environment}"; the forced entry runs only on testnet`,
    );
  if (config.bot.mode !== 'live')
    throw new Error(
      `REFUSED: bot.mode is "${config.bot.mode}"; the forced entry needs mode: live (config/testnet-live.yaml)`,
    );
  if (!config.universe.symbols.includes(symbol))
    throw new Error(`REFUSED: ${symbol} is not in universe.symbols`);
  if (config.strategies.micro_burst.symbol_overrides[symbol]?.enabled === false)
    throw new Error(`REFUSED: ${symbol} is disabled in strategies.micro_burst.symbol_overrides`);
}

const SUCCESS = new Set(['CLOSED_AFTER_HOLD', 'CLOSED_BEFORE_HOLD', 'LEFT_OPEN']);

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(FORCE_ENTRY_HELP);
    return 0;
  }
  const args = parseForceEntryArgs(argv);
  // Loaded lazily so --help and argument errors never build anything.
  const { createAppContext } = await import('../main');
  const { createApplicationInfrastructure } = await import(
    '../bootstrap/ApplicationInfrastructure'
  );
  const { composeStrategyRuntime } = await import('../bootstrap/StrategyComposition');
  const { formatStartupBanner, startupBannerFields } = await import('../bootstrap/StartupBanner');

  const ctx = createAppContext(argv);
  assertForceEntryAllowed(ctx.config, args.symbol);
  const infrastructure = createApplicationInfrastructure(ctx);
  const banner = formatStartupBanner(startupBannerFields(ctx));
  console.log(`${banner}\nFORCED ENTRY: ${args.side} ${args.symbol}, stop ${args.stopBps} bps`);
  infrastructure.logger.info('startup_banner', { ...startupBannerFields(ctx), forcedEntry: args });
  if (infrastructure.telegram && ctx.config.telegram.notifications.startup)
    await infrastructure.telegram
      .sendAlert(
        `🧪 Entrada forzada en TESTNET: ${args.side} ${args.symbol}, stop ${args.stopBps} bps`,
      )
      .catch(() => undefined);

  const composed = composeStrategyRuntime(infrastructure);
  let aborted = false;
  const abort = () => {
    aborted = true;
  };
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  let code = 1;
  let loop: Promise<void> | undefined;
  try {
    ({ loop } = await startRuntimeWithLoop(composed.runtime, (error) =>
      infrastructure.logger.error('testnet_force_entry_loop_failed', { error: String(error) }),
    ));
    const settings = infrastructure.settings;
    const outcome = await runForcedEntry(
      {
        exchange: infrastructure.exchange,
        strategyRuntime: composed.trading.strategyRuntime,
        entries: composed.trading.entries,
        states: composed.trading.states,
        locks: composed.trading.locks,
        closeCoordinator: composed.trading.closeCoordinator,
        protection: composed.trading.protection,
        loop: composed.trading.loop,
        logger: infrastructure.logger,
      },
      args,
      { ...defaultMicroBurstConfig(), ...settings.getMicroBurstConfig().exitPolicy },
      {
        now: Date.now,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        aborted: () => aborted,
      },
    );
    infrastructure.logger.warn('testnet_force_entry_outcome', { ...outcome });
    console.log(
      [
        `RESULT: ${outcome.status} - ${outcome.detail}`,
        ...(outcome.geometry
          ? [
              `stop ${outcome.geometry.stopBps} bps @ ${outcome.geometry.stopPrice}, ` +
                `target ${outcome.geometry.targetBps} bps @ ${outcome.geometry.targetPrice}` +
                (outcome.geometry.targetRaised ? ' (raised to the guard minimum)' : ''),
            ]
          : []),
        `Next: npm run ops:testnet:report -- --config ${ctx.loaded.path}`,
      ].join('\n'),
    );
    code = SUCCESS.has(outcome.status) ? 0 : 1;
  } catch (error) {
    console.error('Forced entry failed:', error instanceof Error ? error.message : error);
  } finally {
    await composed.runtime.stop().catch((error) => {
      console.error('Runtime stop failed:', error);
      code = 1;
    });
    await loop;
  }
  return code;
}

if (require.main === module)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );

/**
 * Initializes the runtime (startup reconciliation, producers) and starts the
 * supervision loop in the background. `runtime.start()` with the loop only returns when
 * the loop stops, so awaiting it never reached the forced entry (testnet 2026-12, F1).
 * Resolves once initialization is done; `loop` settles when the supervision loop ends.
 */
export async function startRuntimeWithLoop(
  runtime: { start(startLoop?: boolean): Promise<void> },
  onLoopError: (error: unknown) => void,
): Promise<{ loop: Promise<void> }> {
  await runtime.start(false);
  return { loop: runtime.start(true).catch(onLoopError) };
}
