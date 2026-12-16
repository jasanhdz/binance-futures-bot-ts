/**
 * Test fixtures for configuration. Use these instead of environment variables.
 *
 *   const config = testConfig({ bot: { mode: 'live' }, risk: { max_trades_per_day: 5 } });
 */
import { parseBotConfig } from '../config/loadConfig';
import type { BotConfig } from '../config/schema';
import { secretsFromEnv, type Secrets } from '../config/secrets';
import type { BinanceConnection } from '../config/views';
import { TradingSettings } from '../app/config/TradingSettings';

type DeepPartial<T> = T extends readonly (infer U)[]
  ? readonly U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/** Raw (YAML-shaped) overrides accepted by testConfig. */
export type TestConfigOverrides = DeepPartial<BotConfig> & Record<string, unknown>;

export const TEST_SYMBOLS = ['ETHUSDT', 'BTCUSDT'] as const;

function merge(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = out[key];
    out[key] =
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      current &&
      typeof current === 'object' &&
      !Array.isArray(current)
        ? merge(current as Record<string, unknown>, value as Record<string, unknown>)
        : value;
  }
  return out;
}

/** Validated BotConfig built from schema defaults plus the given YAML-shaped overrides. */
export function testConfig(overrides: TestConfigOverrides = {}): BotConfig {
  return parseBotConfig(
    merge({ universe: { symbols: [...TEST_SYMBOLS] } }, overrides as Record<string, unknown>),
    'testConfig()',
  );
}

/** Secrets built from an explicit map (never from process.env). */
export function testSecrets(env: Record<string, string> = {}): Secrets {
  return secretsFromEnv(env);
}

export function testBinanceConnection(
  overrides: Partial<BinanceConnection> = {},
): BinanceConnection {
  return {
    environment: 'testnet',
    apiKey: 'synthetic-key',
    apiSecret: 'synthetic-secret',
    restBaseUrl: 'https://exchange.invalid',
    wsBaseUrl: 'wss://exchange.invalid/ws',
    recvWindowMs: 20_000,
    ...overrides,
  };
}

export function testTradingSettings(
  overrides: TestConfigOverrides = {},
  provenance = { codeCommitSha: 'b'.repeat(40), configHash: 'a'.repeat(64) },
): TradingSettings {
  return new TradingSettings(testConfig(overrides), provenance);
}
