/**
 * Entry point of the server-health monitor, a daemon separate from the bot:
 *
 *   npm run ops:server-monitor -- --config config/server-monitor.yaml --env-file <file>
 *   node dist/ops/server-monitor/main.js --config ... --env-file ...   (pm2)
 *   node dist/ops/server-monitor/main.js --once --env-file /dev/null   (manual check)
 *
 * Read-only on the host; only the env file's TELEGRAM_* variables are used.
 */
import os from 'node:os';
import { readFlag } from '../../config/loadConfig';
import { REPO_ROOT, loadSecrets } from '../../config/secrets';
import { TelegramChannels } from '../../notifications/TelegramChannels';
import { evaluateConditions, summarizeSnapshot } from './HealthRules';
import { NodeHostProbes } from './HostProbes';
import { collectHostSnapshot } from './HostSnapshot';
import { FileStateStore } from './MonitorState';
import { ServerMonitor } from './ServerMonitor';
import { loadServerMonitorConfig, type ServerMonitorConfig } from './ServerMonitorConfig';

export const SERVER_MONITOR_HELP = `Usage: node dist/ops/server-monitor/main.js [options]
       npm run ops:server-monitor -- [options]

Server-health monitor (disk, RAM, load, temperature, pm2 processes and jobs, backups,
security updates, NTP, bot /ready). Sends to the Telegram alerts channel only what needs
attention and a daily heartbeat to the reports channel. Read-only on the host.

Options:
  --config <path>     YAML (default: built-in defaults; see config/server-monitor.yaml)
  --env-file <path>   file with TELEGRAM_* variables (default: the repo .env)
  --once              run every check once, print the report and exit (no Telegram,
                      no state written)
  --help              show this help`;

type LogLevel = 'info' | 'warn' | 'error' | 'debug';

/** JSON lines on stdout/stderr (pm2 captures them). Never receives secrets. */
function log(level: LogLevel, msg: string, ctx?: Record<string, unknown>): void {
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...ctx });
  if (level === 'warn' || level === 'error') console.error(line);
  else console.log(line);
}

const logger = {
  debug: (msg: string, ctx?: Record<string, unknown>) => log('debug', msg, ctx),
  info: (msg: string, ctx?: Record<string, unknown>) => log('info', msg, ctx),
  warn: (msg: string, ctx?: Record<string, unknown>) => log('warn', msg, ctx),
  error: (msg: string, ctx?: Record<string, unknown>) => log('error', msg, ctx),
};

export async function runOnce(config: ServerMonitorConfig): Promise<string> {
  const snapshot = await collectHostSnapshot(new NodeHostProbes(), config, {});
  const conditions = evaluateConditions(snapshot, config, { recentRestarts: new Map() });
  const lines = [
    `${config.label}: comprobación única (${new Date(snapshot.nowMs).toISOString()})`,
    '',
    ...summarizeSnapshot(
      snapshot,
      config,
      conditions.map((condition) => condition.key),
    ),
    '',
    conditions.length ? 'Condiciones detectadas:' : 'Sin condiciones de alerta.',
    ...conditions.map(
      (condition) =>
        `- ${condition.key}: ${condition.message}${
          condition.graceMs
            ? ` (se avisa si dura ${Math.round(condition.graceMs / 60_000)} min)`
            : ''
        }`,
    ),
  ];
  return lines.join('\n');
}

async function main(argv: readonly string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(SERVER_MONITOR_HELP);
    return;
  }
  const configPath = readFlag(argv, '--config');
  const config = loadServerMonitorConfig(configPath, { home: os.homedir(), repoDir: REPO_ROOT });
  if (argv.includes('--once')) {
    console.log(await runOnce(config));
    return;
  }

  const envFile = readFlag(argv, '--env-file');
  const secrets = loadSecrets({ envFile });
  if (secrets.source?.explicit && !secrets.source.envFileFound)
    logger.warn('env_file_not_found', { envFile: secrets.source.envFile });
  const channels = TelegramChannels.fromSecrets(secrets.telegram, logger);
  const telegram = channels.isConfigured('alerts');
  logger.info('server_monitor_started', {
    label: config.label,
    config: configPath ?? '(defaults)',
    stateFile: config.state_file,
    intervalS: config.check_interval_s,
    telegram: telegram ? { alerts: 'configured', reports: channels.reportsMode } : 'log_only',
  });
  if (!telegram)
    logger.warn('server_monitor_telegram_not_configured', {
      reason: 'TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID missing; alerts are only logged',
    });

  const monitor = new ServerMonitor({
    config,
    probes: new NodeHostProbes(),
    store: new FileStateStore(config.state_file, (error) =>
      logger.warn('server_monitor_state_unreadable', { file: config.state_file, error }),
    ),
    sender: telegram ? channels : null,
    logger,
  });
  monitor.start();
  const shutdown = (signal: string) => {
    logger.info('server_monitor_stopping', { signal });
    monitor.stop();
    void monitor.idle().finally(() => process.exit(0));
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
