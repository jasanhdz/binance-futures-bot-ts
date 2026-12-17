/**
 * `npm run config:check [-- --config <path>] [-- --env-file <path>]`
 *
 * Loads the YAML config and its `extends` chain, validates the merged result, then
 * prints the files merged, the effective configuration (every default filled in) and
 * which secrets are present. Secret values are never printed. Exits with code 1 and a readable list of problems if invalid.
 */
import * as yaml from 'js-yaml';
import { readBuildInfo } from './buildInfo';
import {
  ConfigError,
  displayConfigPath,
  loadConfig,
  readFlag,
  resolveConfigPath,
} from './loadConfig';
import { activeTestnetFaults } from './schema';
import { credentialsFor, describeSecrets, hasCredentials, loadSecrets } from './secrets';

export function runConfigCheck(argv: readonly string[]): string {
  const envFile = readFlag(argv, '--env-file');
  const secrets = loadSecrets(envFile ? { envFile } : {});
  const loaded = loadConfig({ path: resolveConfigPath(argv), secrets, secretProblems: 'warn' });
  const { config } = loaded;
  const warnings: string[] = (loaded.warnings ?? []).map(
    (problem) => `${problem} - the bot will refuse to start until it is set`,
  );
  if (secrets.source?.explicit && !secrets.source.envFileFound)
    warnings.push(`--env-file ${secrets.source.envFile} does not exist: no secrets loaded from it`);
  if (config.telegram.enabled && (!secrets.telegram.botToken || !secrets.telegram.chatId))
    warnings.push('telegram.enabled is true but TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID are missing');
  if (Boolean(secrets.telegram.reports.botToken) !== Boolean(secrets.telegram.reports.chatId))
    warnings.push(
      'only one of TELEGRAM_REPORTS_BOT_TOKEN/TELEGRAM_REPORTS_CHAT_ID is set: reports go to the alerts channel',
    );
  if (
    config.bot.mode !== 'live' &&
    !hasCredentials(credentialsFor(secrets, config.bot.environment))
  )
    warnings.push(
      `no ${config.bot.environment} API key: running on public market data, the net-loss ledger stays closed`,
    );
  if (config.bot.mode === 'live' && config.bot.environment === 'mainnet')
    warnings.push('LIVE on MAINNET: real money orders will be sent');
  const faults = activeTestnetFaults(config.testnet_faults);
  if (faults.length)
    warnings.push(
      `TESTNET FAULT INJECTION ACTIVE: ${faults.map((key) => `${key}=${config.testnet_faults[key]}`).join(', ')}`,
    );
  return [
    `# config file: ${loaded.path}`,
    '# merged files (base first, later files override):',
    ...(loaded.files ?? [loaded.path]).map((file) => `#   - ${displayConfigPath(file)}`),
    `# config sha256: ${loaded.hash}`,
    `# code commit: ${readBuildInfo().label}`,
    '# secrets (.env):',
    ...Object.entries(describeSecrets(secrets)).map(([name, state]) => `#   ${name}: ${state}`),
    ...(warnings.length ? ['# warnings:', ...warnings.map((w) => `#   - ${w}`)] : []),
    '# effective configuration:',
    yaml.dump(config, { lineWidth: 120, noRefs: true }).trimEnd(),
    '# OK',
  ].join('\n');
}

if (require.main === module) {
  try {
    console.log(runConfigCheck(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof ConfigError ? error.message : String(error));
    process.exitCode = 1;
  }
}
