import { createApplicationInfrastructure } from './app/bootstrap/ApplicationInfrastructure';
import type { AppContext } from './app/bootstrap/AppContext';
import { formatStartupBanner, startupBannerFields } from './app/bootstrap/StartupBanner';
import { readBuildInfo } from './config/buildInfo';
import { ConfigError, loadConfig, readFlag, resolveConfigPath } from './config/loadConfig';
import { loadSecrets } from './config/secrets';
import { createCommandListener } from './app/bootstrap/CommandComposition';
import { composeStrategyRuntime } from './app/bootstrap/StrategyComposition';
import { MarketDataDiagnosticsServer } from './app/diagnostics/MarketDataDiagnosticsServer';

export async function cleanupFailedStartup(input: {
  commands?: { stop(): void } | null;
  service: { stop(): Promise<void> };
  diagnostics: { stop(): Promise<void> };
  logger: { error(message: string, context?: unknown): void };
}): Promise<void> {
  input.commands?.stop();
  await input.service.stop().catch((error) => {
    input.logger.error('startup_cleanup_failed', { error: String(error) });
  });
  await input.diagnostics.stop().catch((error) => {
    input.logger.error('startup_diagnostics_cleanup_failed', { error: String(error) });
  });
}

/**
 * Reads everything decided at startup: YAML config (`--config <path>` or BOT_CONFIG,
 * default config/bot.yaml), secrets from .env (`--env-file <path>` to override) and the
 * running git commit. Throws ConfigError with a readable list of problems.
 */
export function createAppContext(argv: readonly string[] = process.argv.slice(2)): AppContext {
  const envFile = readFlag(argv, '--env-file');
  const secrets = loadSecrets(envFile ? { envFile } : {});
  const loaded = loadConfig({ path: resolveConfigPath(argv), secrets });
  return { config: loaded.config, loaded, secrets, build: readBuildInfo() };
}

/** Process entry point and application composition root. */
async function main(): Promise<void> {
  let ctx: AppContext;
  try {
    ctx = createAppContext();
  } catch (error) {
    console.error(error instanceof ConfigError ? error.message : error);
    process.exitCode = 1;
    return;
  }

  const infrastructure = createApplicationInfrastructure(ctx);
  const banner = startupBannerFields(ctx);
  console.log(formatStartupBanner(banner));
  infrastructure.logger.info('startup_banner', { ...banner });
  if (infrastructure.telegram && ctx.config.telegram.notifications.startup)
    void infrastructure.telegram
      .sendAlert(formatStartupBanner(banner))
      .catch((error) =>
        infrastructure.logger.error('startup_banner_telegram_failed', { error: String(error) }),
      );

  const runtime = composeStrategyRuntime(infrastructure);
  const commands = createCommandListener(infrastructure, runtime);
  const diagnostics = new MarketDataDiagnosticsServer({
    getDiagnostics: () => runtime.service.getMarketDataDiagnostics(),
    logger: infrastructure.logger,
    host: ctx.config.diagnostics.host,
    port: ctx.config.diagnostics.port,
  });
  if (ctx.config.diagnostics.enabled) diagnostics.start();

  let shutdownStarted = false;
  const shutdown = async (signal: 'SIGINT' | 'SIGTERM'): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    commands?.stop();
    const completed = await stopWithTimeout(runtime.service.stop(), infrastructure.logger, signal);
    await diagnostics.stop().catch((error) =>
      infrastructure.logger.error('market_data_diagnostics_stop_failed', {
        error: String(error),
      }),
    );
    process.exit(completed ? 0 : 1);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    commands?.start();
    await runtime.service.start();
  } catch (error) {
    console.error('Fatal startup error:', error);
    await cleanupFailedStartup({
      commands,
      service: runtime.service,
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
