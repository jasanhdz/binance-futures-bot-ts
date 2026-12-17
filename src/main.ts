import { createApplicationInfrastructure } from './bootstrap/ApplicationInfrastructure';
import type { AppContext } from './bootstrap/AppContext';
import { formatStartupBanner, startupBannerFields } from './bootstrap/StartupBanner';
import { readBuildInfo } from './config/buildInfo';
import { ConfigError, loadConfig, readFlag, resolveConfigPath } from './config/loadConfig';
import { loadSecrets } from './config/secrets';
import { runtimePaths } from './config/paths';
import { createCommandListener } from './bootstrap/CommandComposition';
import { composeStrategyRuntime } from './bootstrap/StrategyComposition';
import { MarketDataDiagnosticsServer } from './observability/MarketDataDiagnosticsServer';
import { runStartupCheck } from './bootstrap/StartupCheck';
import { composeHealth } from './bootstrap/HealthComposition';

export const HELP_TEXT = `Usage: node dist/main.js [options]

Runs berzerker, the Binance USDT-M futures bot (supervision loop + strategy producers).

Options:
  --config <path>    YAML config (default: $BOT_CONFIG or config/testnet.yaml)
  --env-file <path>  secrets file (default: .env)
  --check            load config and secrets, build every runtime object offline
                     (no exchange, Telegram or network access), print a summary, exit
  --help             show this help

Related: npm run config:check, npm run risk:reset -- --reason "<why>"`;

export async function cleanupFailedStartup(input: {
  commands?: { stop(): void } | null;
  service: { stop(): Promise<void> };
  diagnostics: { stop(): Promise<void> };
  logger: {
    warn(message: string, context?: unknown): void;
    error(message: string, context?: unknown): void;
  };
}): Promise<void> {
  input.commands?.stop();
  await input.service.stop().catch((error) => {
    input.logger.error('startup_cleanup_failed', { error: String(error) });
  });
  await input.diagnostics.stop().catch((error) => {
    input.logger.warn('startup_diagnostics_cleanup_failed', { error: String(error) });
  });
}

/**
 * Reads everything decided at startup: YAML config (`--config <path>` or BOT_CONFIG,
 * default config/testnet.yaml + its `extends` chain), secrets from .env (`--env-file <path>` to override) and the
 * running git commit. Throws ConfigError with a readable list of problems.
 */
export function createAppContext(
  argv: readonly string[] = process.argv.slice(2),
  options: { offlineCheck?: boolean } = {},
): AppContext {
  const envFile = readFlag(argv, '--env-file');
  const secrets = loadSecrets(envFile ? { envFile } : {});
  // Only the offline `--check` tolerates missing live credentials (reported as warnings).
  const loaded = loadConfig({
    path: resolveConfigPath(argv),
    secrets,
    secretProblems: options.offlineCheck ? 'warn' : 'throw',
  });
  return {
    config: loaded.config,
    loaded,
    secrets,
    build: readBuildInfo(),
    paths: runtimePaths(loaded.config),
  };
}

/** Process entry point and application composition root. */
async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP_TEXT);
    return;
  }
  let ctx: AppContext;
  try {
    ctx = createAppContext(argv, { offlineCheck: argv.includes('--check') });
  } catch (error) {
    console.error(error instanceof ConfigError ? error.message : error);
    process.exitCode = 1;
    return;
  }
  if (argv.includes('--check')) {
    try {
      console.log(runStartupCheck(ctx));
    } catch (error) {
      console.error('Startup check failed:', error);
      process.exitCode = 1;
    }
    return;
  }

  const infrastructure = createApplicationInfrastructure(ctx);
  const banner = startupBannerFields(ctx);
  console.log(formatStartupBanner(banner));
  infrastructure.logger.info('startup_banner', { ...banner });
  // Telegram gets ONE startup notice (Spanish), sent by the runtime once the account and
  // positions are known (StartupReport); the console banner above is not sent.
  let previousBootAgoMs: number | undefined;
  const runtime = composeStrategyRuntime(infrastructure, {
    previousBootAgoMs: () => previousBootAgoMs,
  });
  const health = composeHealth({
    config: ctx.config,
    paths: ctx.paths,
    logger: infrastructure.logger,
    exchange: infrastructure.exchange,
    runtime: runtime.runtime,
    telegram: infrastructure.telegram,
  });
  previousBootAgoMs = health.recordBoot();
  const commands = createCommandListener(infrastructure, runtime, health);
  const diagnostics = new MarketDataDiagnosticsServer({
    getDiagnostics: () => runtime.runtime.getMarketDataDiagnostics(),
    getLiveness: health.liveness,
    getReadiness: health.readiness,
    logger: infrastructure.logger,
    host: ctx.config.diagnostics.host,
    port: ctx.config.diagnostics.port,
  });
  if (ctx.config.diagnostics.enabled) diagnostics.start();
  health.start();

  let shutdownStarted = false;
  const shutdown = async (signal: 'SIGINT' | 'SIGTERM'): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    commands?.stop();
    health.stop();
    const completed = await stopWithTimeout(runtime.runtime.stop(), infrastructure.logger, signal);
    await diagnostics.stop().catch((error) =>
      infrastructure.logger.warn('market_data_diagnostics_stop_failed', {
        error: String(error),
      }),
    );
    process.exit(completed ? 0 : 1);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    commands?.start();
    await runtime.runtime.start();
  } catch (error) {
    console.error('Fatal startup error:', error);
    health.stop();
    await cleanupFailedStartup({
      commands,
      service: runtime.runtime,
      diagnostics,
      logger: infrastructure.logger,
    });
    process.exitCode = 1;
  }
}

async function stopWithTimeout(
  stop: Promise<void>,
  logger: {
    info(message: string, context?: unknown): void;
    error(message: string, context?: unknown): void;
  },
  signal: 'SIGINT' | 'SIGTERM',
): Promise<boolean> {
  const timeoutMs = 15_000;
  logger.info('shutdown_started', { signal, timeoutMs });
  try {
    const completed = await Promise.race([
      stop.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
    if (!completed) logger.error('shutdown_timeout', { signal, timeoutMs });
    else logger.info('shutdown_completed', { signal });
    return completed;
  } catch (error) {
    logger.error('shutdown_failed', { signal, error: String(error) });
    return false;
  }
}

if (require.main === module) void main();
