/**
 * Loads `config/bot.yaml` (or the file chosen with `--config <path>` / `BOT_CONFIG`),
 * validates it against the schema and returns a deep-frozen `BotConfig`.
 *
 * The config is read once at startup. To apply a change, restart the bot.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as yaml from 'js-yaml';
import { ZodError } from 'zod';
import { BotConfigSchema, activeTestnetFaults, type BotConfig } from './schema';
import {
  REPO_ROOT,
  configPathFromEnv,
  credentialsFor,
  hasCredentials,
  type Secrets,
} from './secrets';
import { microBurstRuntimeConfig } from './views';

export const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'config', 'bot.yaml');

export interface LoadedConfig {
  readonly config: BotConfig;
  /** Absolute path of the YAML file that was loaded. */
  readonly path: string;
  /** sha256 (hex) of the canonical, fully-defaulted config. Stamped on logs and trades. */
  readonly hash: string;
  /**
   * Secret problems downgraded to warnings (`secretProblems: 'warn'`, offline checks
   * only). Real startup uses the default `'throw'` and never gets here with problems.
   */
  readonly warnings?: readonly string[];
}

export class ConfigError extends Error {
  constructor(
    readonly source: string,
    readonly problems: readonly string[],
  ) {
    super(
      [`Invalid bot configuration (${source}):`, ...problems.map((p) => `  - ${p}`)].join('\n'),
    );
    this.name = 'ConfigError';
  }
}

/** `--config <path>` / `--config=<path>` wins, then BOT_CONFIG, then config/bot.yaml. */
export function resolveConfigPath(
  argv: readonly string[] = process.argv.slice(2),
  envPath: string | undefined = configPathFromEnv(),
): string {
  const fromArgs = readFlag(argv, '--config');
  const chosen = fromArgs ?? envPath;
  return chosen ? path.resolve(chosen) : DEFAULT_CONFIG_PATH;
}

/** Reads `--name value` or `--name=value` from argv. */
export function readFlag(argv: readonly string[], name: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === name) return argv[index + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

/** Validates an already-parsed YAML/JSON object. Throws ConfigError with every problem found. */
export function parseBotConfig(raw: unknown, source = '<inline>'): BotConfig {
  let config: BotConfig;
  try {
    config = BotConfigSchema.parse(raw ?? {});
  } catch (error) {
    if (error instanceof ZodError) throw new ConfigError(source, formatZodError(error));
    throw error;
  }
  try {
    // Domain-level checks owned by the strategy code (exit-policy coherence, risk policy).
    microBurstRuntimeConfig(config);
  } catch (error) {
    throw new ConfigError(source, [
      `strategies.micro_burst: rejected by strategy validation (${(error as Error).message})`,
    ]);
  }
  return deepFreeze(config);
}

/**
 * Cross-checks that need secrets. Live trading needs API keys for the selected
 * environment; shadow/off modes run with public market data only.
 */
export function checkSecretsForConfig(config: BotConfig, secrets: Secrets): string[] {
  const problems: string[] = [];
  if (
    config.bot.mode === 'live' &&
    !hasCredentials(credentialsFor(secrets, config.bot.environment))
  )
    problems.push(
      `bot.mode is "live" but no Binance ${config.bot.environment} API key/secret is set in .env ` +
        (config.bot.environment === 'testnet'
          ? '(BINANCE_TESTNET_API_KEY/SECRET or BINANCE_API_KEY/SECRET)'
          : '(BINANCE_API_KEY/SECRET)'),
    );
  return problems;
}

export function loadConfig(
  options: {
    path?: string;
    secrets?: Secrets;
    /**
     * 'throw' (default, real startup): missing live credentials are a ConfigError.
     * 'warn' (offline checks: `config:check`, `--check`): reported in `warnings`.
     */
    secretProblems?: 'throw' | 'warn';
  } = {},
): LoadedConfig {
  const file = path.resolve(options.path ?? resolveConfigPath());
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new ConfigError(file, [`cannot read file: ${(error as Error).message}`]);
  }
  let raw: unknown;
  try {
    raw = yaml.load(text);
  } catch (error) {
    throw new ConfigError(file, [`YAML syntax error: ${(error as Error).message}`]);
  }
  const config = parseBotConfig(raw, file);
  const problems = options.secrets ? checkSecretsForConfig(config, options.secrets) : [];
  if (problems.length && options.secretProblems !== 'warn') throw new ConfigError(file, problems);
  return Object.freeze({
    config,
    path: file,
    hash: configHash(config),
    ...(problems.length ? { warnings: Object.freeze(problems) } : {}),
  });
}

/**
 * The all-off `testnet_faults` section is left out of the hash so configs that do
 * not use fault injection keep the hash they had before the section existed.
 */
export function configHash(config: BotConfig): string {
  const { testnet_faults: faults, ...rest } = config;
  const hashed = activeTestnetFaults(faults).length ? config : rest;
  return createHash('sha256').update(canonicalJson(hashed)).digest('hex');
}

function formatZodError(error: ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length ? issue.path.join('.') : '(root)';
    if (issue.code === 'unrecognized_keys')
      return `${where}: unknown key(s) ${issue.keys.map((k) => `"${k}"`).join(', ')}`;
    if (issue.code === 'invalid_type' && /received undefined$/.test(issue.message))
      return `${where}: is required`;
    return `${where}: ${issue.message}`;
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`;
  return JSON.stringify(value);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
