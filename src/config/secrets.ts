/**
 * Secrets and process-environment access.
 *
 * This is the ONLY module in `src/` that reads `process.env` (the other exception
 * is test-run detection via NODE_ENV in src/exchange/shared-binance-rate-limit.js).
 * `.env` holds credentials and identities only; every trading or operational
 * decision lives in the YAML config (see `schema.ts`).
 *
 * Recognised variables:
 *   BINANCE_API_KEY / BINANCE_API_SECRET                  mainnet (and testnet fallback)
 *   BINANCE_TESTNET_API_KEY / BINANCE_TESTNET_API_SECRET  optional testnet credentials
 *   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID                 alerts channel ("Monitor" bot) and commands
 *   TELEGRAM_REPORTS_BOT_TOKEN / TELEGRAM_REPORTS_CHAT_ID optional reports channel ("Logs" bot);
 *                                                         missing -> reports go to the alerts channel
 *   TELEGRAM_ALLOWED_USER_IDS                             comma list allowed to run /reset_risk
 *   BOT_CONFIG                                            optional path to the YAML config
 *                                                         (the only non-secret variable)
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import type { BotEnvironment } from './schema';

export interface BinanceCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
}

export interface Secrets {
  readonly binance: {
    readonly mainnet: BinanceCredentials;
    readonly testnet: BinanceCredentials;
  };
  readonly telegram: {
    /** Alerts channel (TELEGRAM_BOT_TOKEN). Also the bot that receives /commands. */
    readonly botToken: string;
    readonly chatId: string;
    readonly allowedUserIds: readonly string[];
    /** Optional reports channel; empty values mean "use the alerts channel". */
    readonly reports: TelegramBotCredentials;
  };
  /** Where the values came from (not secret). Absent when built from a plain env map. */
  readonly source?: SecretsSource;
}

export interface TelegramBotCredentials {
  readonly botToken: string;
  readonly chatId: string;
}

export interface SecretsSource {
  /** Absolute or as-given path of the env file that was looked up. */
  readonly envFile: string;
  /** False when the file does not exist: only the real process environment was used. */
  readonly envFileFound: boolean;
  /** True when the path came from `--env-file` (a missing explicit file is suspicious). */
  readonly explicit: boolean;
}

export const REPO_ROOT = path.resolve(__dirname, '../..');
export const DEFAULT_ENV_FILE = path.join(REPO_ROOT, '.env');

type EnvSource = Readonly<Record<string, string | undefined>>;

/**
 * Reads secrets from the `.env` file (if present) overlaid by the real process
 * environment. `process.env` itself is never mutated.
 */
export function loadSecrets(options: { envFile?: string; env?: EnvSource } = {}): Secrets {
  const envFile = options.envFile ?? DEFAULT_ENV_FILE;
  const envFileFound = fs.existsSync(envFile);
  const fromFile =
    options.env === undefined && envFileFound ? parseDotenv(fs.readFileSync(envFile)) : {};
  return Object.freeze({
    ...secretsFromEnv({ ...fromFile, ...(options.env ?? process.env) }),
    source: Object.freeze({ envFile, envFileFound, explicit: options.envFile !== undefined }),
  });
}

export function secretsFromEnv(env: EnvSource): Secrets {
  const read = (name: string): string => (env[name] ?? '').trim();
  const mainnet = { apiKey: read('BINANCE_API_KEY'), apiSecret: read('BINANCE_API_SECRET') };
  const testnetKey = read('BINANCE_TESTNET_API_KEY');
  const testnetSecret = read('BINANCE_TESTNET_API_SECRET');
  return Object.freeze({
    binance: Object.freeze({
      mainnet: Object.freeze(mainnet),
      // Dedicated testnet keys win; otherwise BINANCE_API_KEY is assumed to be a testnet key
      // when the YAML selects `environment: testnet` (keeps single-account .env files working).
      testnet: Object.freeze(
        testnetKey || testnetSecret ? { apiKey: testnetKey, apiSecret: testnetSecret } : mainnet,
      ),
    }),
    telegram: Object.freeze({
      botToken: read('TELEGRAM_BOT_TOKEN'),
      chatId: read('TELEGRAM_CHAT_ID'),
      allowedUserIds: Object.freeze(
        read('TELEGRAM_ALLOWED_USER_IDS')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean),
      ),
      reports: Object.freeze({
        botToken: read('TELEGRAM_REPORTS_BOT_TOKEN'),
        chatId: read('TELEGRAM_REPORTS_CHAT_ID'),
      }),
    }),
  });
}

export function credentialsFor(secrets: Secrets, environment: BotEnvironment): BinanceCredentials {
  return secrets.binance[environment];
}

export function hasCredentials(credentials: BinanceCredentials): boolean {
  return credentials.apiKey.length > 0 && credentials.apiSecret.length > 0;
}

/** `BOT_CONFIG` - the only non-secret variable, used to select a YAML file. */
export function configPathFromEnv(env: EnvSource = process.env): string | undefined {
  const value = (env.BOT_CONFIG ?? '').trim();
  return value || undefined;
}

/** Minimal environment for child processes spawned by research tooling (never forwards secrets). */
export function minimalChildEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', ...extra };
}

/** Redacted view for logs and `config:check`: shows presence only, never values. */
export function describeSecrets(secrets: Secrets): Record<string, string> {
  const present = (value: string) => (value ? 'set' : 'missing');
  const dedicatedTestnet = secrets.binance.testnet !== secrets.binance.mainnet;
  return {
    BINANCE_API_KEY: present(secrets.binance.mainnet.apiKey),
    BINANCE_API_SECRET: present(secrets.binance.mainnet.apiSecret),
    BINANCE_TESTNET_API_KEY: dedicatedTestnet
      ? present(secrets.binance.testnet.apiKey)
      : 'missing (falls back to BINANCE_API_KEY)',
    BINANCE_TESTNET_API_SECRET: dedicatedTestnet
      ? present(secrets.binance.testnet.apiSecret)
      : 'missing (falls back to BINANCE_API_SECRET)',
    TELEGRAM_BOT_TOKEN: present(secrets.telegram.botToken),
    TELEGRAM_CHAT_ID: present(secrets.telegram.chatId),
    TELEGRAM_REPORTS_BOT_TOKEN: secrets.telegram.reports.botToken
      ? 'set'
      : 'missing (reports go to the alerts channel)',
    TELEGRAM_REPORTS_CHAT_ID: secrets.telegram.reports.chatId
      ? 'set'
      : 'missing (reports go to the alerts channel)',
    TELEGRAM_ALLOWED_USER_IDS: secrets.telegram.allowedUserIds.length
      ? `${secrets.telegram.allowedUserIds.length} id(s)`
      : 'missing',
  };
}
