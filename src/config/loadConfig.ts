/**
 * Loads `config/testnet.yaml` (or the file chosen with `--config <path>` / `BOT_CONFIG`),
 * resolves its `extends:` chain (overlay over base), validates the merged result against
 * the schema and returns a deep-frozen `BotConfig`.
 *
 * Layering: a file may declare `extends: <relative path>` at its root. The parent is
 * loaded first (recursively; cycles are rejected) and the child is deep-merged over it:
 * objects merge key by key, arrays and scalars replace. Validation, defaults and the
 * config hash all apply to the merged result only.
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

export const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'config', 'testnet.yaml');

export interface LoadedConfig {
  readonly config: BotConfig;
  /** Absolute path of the YAML file that was loaded (the entry of the `extends` chain). */
  readonly path: string;
  /**
   * Absolute paths of every file merged, base first and `path` last. Absent only in
   * hand-built fixtures; `loadConfig` always sets it.
   */
  readonly files?: readonly string[];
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

/** `--config <path>` / `--config=<path>` wins, then BOT_CONFIG, then config/testnet.yaml. */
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

/** Which file set a given key path (layered configs); undefined when unknown. */
export type ConfigOrigin = (keyPath: readonly PropertyKey[]) => string | undefined;

/**
 * Validates an already-parsed YAML/JSON object. Throws ConfigError with every problem
 * found. `origin` (layered configs) lets each problem name the file the key came from.
 */
export function parseBotConfig(
  raw: unknown,
  source = '<inline>',
  origin?: ConfigOrigin,
): BotConfig {
  let config: BotConfig;
  try {
    config = BotConfigSchema.parse(raw ?? {});
  } catch (error) {
    if (error instanceof ZodError) throw new ConfigError(source, formatZodError(error, origin));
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
  const layers = resolveConfigLayers(file);
  const config = parseBotConfig(
    layers.raw,
    file,
    layers.files.length > 1 ? layers.origin : undefined,
  );
  const problems = options.secrets ? checkSecretsForConfig(config, options.secrets) : [];
  if (problems.length && options.secretProblems !== 'warn') throw new ConfigError(file, problems);
  return Object.freeze({
    config,
    path: file,
    files: Object.freeze([...layers.files]),
    hash: configHash(config),
    ...(problems.length ? { warnings: Object.freeze(problems) } : {}),
  });
}

export interface ConfigLayers {
  /** Merged raw document (before schema defaults), without the `extends` key. */
  readonly raw: Record<string, unknown>;
  /** Absolute paths merged, base first, the requested file last. */
  readonly files: readonly string[];
  /** File (repo-relative when inside the repo) that last set a key path. */
  readonly origin: ConfigOrigin;
}

/** Root key naming the parent file of an overlay (relative to the overlay's directory). */
export const EXTENDS_KEY = 'extends';

/**
 * Reads `file` and its `extends` chain and deep-merges them (objects merge, arrays and
 * scalars replace). Throws ConfigError on unreadable files, YAML errors, a non-mapping
 * document, a malformed `extends` or a cycle. Does not validate against the schema.
 */
export function resolveConfigLayers(file: string): ConfigLayers {
  const origins = new Map<string, string>();
  const files: string[] = [];
  const raw = loadLayer(path.resolve(file), [], files, origins);
  return Object.freeze({
    raw,
    files: Object.freeze(files),
    origin: (keyPath: readonly PropertyKey[]) => {
      for (let length = keyPath.length; length > 0; length -= 1) {
        const found = origins.get(originKey(keyPath.slice(0, length)));
        if (found) return found;
      }
      return undefined;
    },
  });
}

function loadLayer(
  file: string,
  chain: readonly string[],
  files: string[],
  origins: Map<string, string>,
): Record<string, unknown> {
  if (chain.includes(file))
    throw new ConfigError(chain[0], [
      `extends: cycle detected (${[...chain, file].map(displayConfigPath).join(' -> ')})`,
    ]);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const via = chain.length ? ` (extended by ${displayConfigPath(chain[chain.length - 1])})` : '';
    throw new ConfigError(file, [`cannot read file${via}: ${(error as Error).message}`]);
  }
  let document: unknown;
  try {
    document = yaml.load(text);
  } catch (error) {
    throw new ConfigError(file, [`YAML syntax error: ${(error as Error).message}`]);
  }
  document ??= {};
  if (!isPlainObject(document))
    throw new ConfigError(file, ['(root): the document must be a mapping of sections']);
  const { [EXTENDS_KEY]: parentRef, ...own } = document;
  let base: Record<string, unknown> = {};
  if (parentRef !== undefined) {
    if (typeof parentRef !== 'string' || !parentRef.trim())
      throw new ConfigError(file, [`${EXTENDS_KEY}: must be a relative path to another YAML file`]);
    if (path.isAbsolute(parentRef))
      throw new ConfigError(file, [
        `${EXTENDS_KEY}: must be relative to the file's directory, got "${parentRef}"`,
      ]);
    base = loadLayer(
      path.resolve(path.dirname(file), parentRef.trim()),
      [...chain, file],
      files,
      origins,
    );
  }
  files.push(file);
  recordOrigins(own, [], displayConfigPath(file), origins);
  return deepMerge(base, own);
}

/** Objects merge key by key; anything else (arrays, scalars, null) in `over` replaces. */
export function deepMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = merged[key];
    merged[key] =
      isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
  }
  return merged;
}

function recordOrigins(
  value: Record<string, unknown>,
  prefix: readonly string[],
  file: string,
  origins: Map<string, string>,
): void {
  for (const [key, child] of Object.entries(value)) {
    const keyPath = [...prefix, key];
    origins.set(originKey(keyPath), file);
    if (isPlainObject(child)) recordOrigins(child, keyPath, file, origins);
  }
}

function originKey(keyPath: readonly PropertyKey[]): string {
  return JSON.stringify(keyPath.map(String));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Repo-relative path when the file is inside the repository, else the absolute path. */
export function displayConfigPath(file: string): string {
  const relative = path.relative(REPO_ROOT, file);
  return relative.startsWith('..') || path.isAbsolute(relative) ? file : relative;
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

function formatZodError(error: ZodError, origin?: ConfigOrigin): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length ? issue.path.join('.') : '(root)';
    if (issue.code === 'unrecognized_keys') {
      const sources = new Set(
        issue.keys.map((key) => origin?.([...issue.path, key])).filter((file) => file),
      );
      const from = sources.size ? ` (in ${[...sources].join(', ')})` : '';
      return `${where}: unknown key(s) ${issue.keys.map((k) => `"${k}"`).join(', ')}${from}`;
    }
    if (issue.code === 'invalid_type' && /received undefined$/.test(issue.message))
      return `${where}: is required`;
    const file = issue.path.length ? origin?.(issue.path) : undefined;
    return `${where}: ${issue.message}${file ? ` (set in ${file})` : ''}`;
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
