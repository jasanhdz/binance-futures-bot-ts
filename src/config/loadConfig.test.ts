import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConfigError,
  DEFAULT_CONFIG_PATH,
  checkSecretsForConfig,
  configHash,
  deepMerge,
  loadConfig,
  parseBotConfig,
  resolveConfigLayers,
  resolveConfigPath,
} from './loadConfig';
import { REPO_ROOT } from './secrets';
import {
  cappedStrategyMode,
  comboTrendFundingSettings,
  decisionBlackBoxSettings,
  fundingXsSettings,
  microBurstRuntimeConfig,
  trendEnsembleSettings,
  protectionConfig,
  riskConfig,
} from './views';
import { testConfig, testSecrets } from '../testing/testConfig';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeYaml(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-config-'));
  dirs.push(dir);
  const file = path.join(dir, 'bot.yaml');
  fs.writeFileSync(file, text);
  return file;
}

function problems(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  throw new Error('expected ConfigError');
}

describe('bot config schema', () => {
  it('fills safe defaults from a minimal file: testnet + shadow', () => {
    const config = parseBotConfig({ universe: { symbols: ['btcusdt'] } });
    expect(config.bot).toEqual({ name: 'berzerker', environment: 'testnet', mode: 'shadow' });
    expect(config.universe.symbols).toEqual(['BTCUSDT']);
    expect(config.risk).toMatchObject({
      per_trade_pct: 0.005,
      max_leverage: 5,
      max_open_positions: 1,
      max_consecutive_losses: 3,
      max_trades_per_day: 20,
      daily_loss_stop_pct: 0.03,
      fee_reserve_bps: 14,
      stop_stress_bps: 10,
    });
    expect(config.runtime.adoption_scan_interval_ms).toBe(30_000);
    expect(config.telegram.commands_enabled).toBe(false);
    expect(config.telegram.action_commands_enabled).toBe(false);
    expect(config.telegram.server_monitor_state_file).toBe(
      '~/.local/state/berzerker-monitor/state.json',
    );
    expect(Object.isFrozen(config.risk)).toBe(true);
  });

  it('defaults the decision black box to actionable with a bounded disk budget', () => {
    const config = parseBotConfig({ universe: { symbols: ['BTCUSDT'] } });
    expect(config.observability.decision_blackbox).toEqual({
      mode: 'actionable',
      hold_sample_rate: 0,
      full_replay_for: ['ENTRY_INTENT', 'FINAL_VALIDATION', 'REJECTED_AT_EXECUTION'],
      retention_days: 14,
      max_total_mb: 5_000,
      retention_check_interval_ms: 600_000,
      summary_interval_ms: 300_000,
    });
    expect(config.execution.shadow_paper_equity_usdt).toBe(1_000);
    expect(decisionBlackBoxSettings(config)).toMatchObject({
      mode: 'actionable',
      maxTotalBytes: 5_000 * 1024 * 1024,
    });
    expect(
      problems(() =>
        parseBotConfig({
          universe: { symbols: ['BTCUSDT'] },
          observability: {
            decision_blackbox: { mode: 'everything', hold_sample_rate: 2, full_replay_for: ['X'] },
          },
        }),
      ).join('\n'),
    ).toMatch(/observability\.decision_blackbox\.mode/);
  });

  it.each([
    'config/testnet.yaml',
    'config/mainnet.yaml',
    'config/testnet-live.yaml',
    'config/testnet-trend-live.yaml',
    'config/bot.yaml',
    'config/bot.mainnet.yaml',
    'config/bot.testnet-live.yaml',
  ])('%s ships the black box in actionable mode', (file) => {
    const { config } = loadConfig({
      path: path.join(REPO_ROOT, file),
      secrets: testSecrets(),
      secretProblems: 'warn',
    });
    expect(config.observability.decision_blackbox.mode).toBe('actionable');
    expect(config.execution.shadow_paper_equity_usdt).toBe(1_000);
  });

  it('rejects unknown keys with the exact path', () => {
    expect(
      problems(() =>
        parseBotConfig({
          universe: { symbols: ['BTCUSDT'] },
          risk: { max_trades_per_dya: 3 },
          strategies: { micro_burst: { contextual_risk: { margin_fraction: 0.9 } } },
          TRADING: {},
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        '(root): unknown key(s) "TRADING"',
        'risk: unknown key(s) "max_trades_per_dya"',
        'strategies.micro_burst: unknown key(s) "contextual_risk"',
      ]),
    );
  });

  it('defaults health alerts on, with Telegram delivery and sane thresholds', () => {
    const config = parseBotConfig({ universe: { symbols: ['BTCUSDT'] } });
    expect(config.alerts).toEqual({
      enabled: true,
      telegram: true,
      check_interval_ms: 60_000,
      repeat_after_ms: 3_600_000,
      notify_recovery: true,
      market_data_stale_ms: 300_000,
      ready_market_data_max_age_ms: 30_000,
      ws_disconnected_ms: 300_000,
      loop_stalled_ms: 60_000,
      clock_max_offset_ms: 1_000,
      clock_sync_max_age_ms: 600_000,
      disk_min_free_mb: 1_024,
      disk_max_used_pct: 0.9,
      data_dir_max_mb: 20_000,
      logs_dir_max_mb: 10_000,
      dir_size_check_interval_ms: 600_000,
      restart_max_boots: 5,
      restart_window_ms: 1_800_000,
    });
    const found = problems(() =>
      parseBotConfig({
        universe: { symbols: ['BTCUSDT'] },
        alerts: { check_interval_ms: 100, disk_max_used_pct: 1.5, restart_max_boots: 0, typo: 1 },
      }),
    ).join('\n');
    expect(found).toMatch(/alerts\.check_interval_ms/);
    expect(found).toMatch(/alerts\.disk_max_used_pct/);
    expect(found).toMatch(/alerts\.restart_max_boots/);
    expect(found).toMatch(/typo/);
  });

  it('requires a non-empty universe and rejects out-of-range values', () => {
    expect(problems(() => parseBotConfig({}))).toEqual(['universe: is required']);
    const found = problems(() =>
      parseBotConfig({
        bot: { mode: 'paper' },
        universe: { symbols: ['BTCUSDT', 'BTCUSDT'] },
        protection: { hard_stop_roe: 0.1, leverage: 500 },
        risk: {
          daily_loss_stop_pct: 1.5,
          max_liquidity_stress: -1,
          per_trade_pct: 0.2,
          max_leverage: 0,
        },
        diagnostics: { port: 70000 },
      }),
    );
    expect(found.join('\n')).toMatch(/bot\.mode/);
    expect(found.join('\n')).toMatch(/risk\.daily_loss_stop_pct/);
    expect(found.join('\n')).toMatch(/risk\.max_liquidity_stress/);
    expect(found.join('\n')).toMatch(/protection\.hard_stop_roe/);
    expect(found.join('\n')).toMatch(/protection\.leverage/);
    expect(found.join('\n')).toMatch(/risk\.per_trade_pct/);
    expect(found.join('\n')).toMatch(/risk\.max_leverage/);
    expect(found.join('\n')).toMatch(/diagnostics\.port/);
  });

  it('applies cross-field checks', () => {
    expect(
      problems(() => parseBotConfig({ universe: { symbols: ['BTCUSDT', 'BTCUSDT'] } })),
    ).toEqual(['universe.symbols: universe.symbols contains duplicates']);
    expect(
      problems(() =>
        parseBotConfig({
          universe: { symbols: ['BTCUSDT'] },
          strategies: { micro_burst: { symbol_overrides: { ETHUSDT: { enabled: false } } } },
        }),
      ),
    ).toEqual([
      'strategies.micro_burst.symbol_overrides.ETHUSDT: ETHUSDT is not listed in universe.symbols',
    ]);
    expect(
      problems(() =>
        parseBotConfig({
          universe: { symbols: ['BTCUSDT'] },
          risk: { fee_reserve_bps: 10 },
          strategies: {
            micro_burst: { exit_policy: { exit_estimated_round_trip_cost_bps: 14 } },
          },
        }),
      )[0],
    ).toMatch(/fee_reserve_bps \(10\) must be >= /);
    expect(
      problems(() =>
        parseBotConfig({
          universe: { symbols: ['BTCUSDT'] },
          execution: { confirmation_attempts: 4, confirmation_delays_ms: [100] },
        }),
      )[0],
    ).toMatch(/confirmation_delays_ms/);
  });

  it('surfaces strategy-level validation as a config error', () => {
    expect(
      problems(() =>
        parseBotConfig({
          universe: { symbols: ['BTCUSDT'] },
          strategies: { micro_burst: { exit_policy: { exit_structural_lock_progress: 1.5 } } },
        }),
      )[0],
    ).toMatch(/strategies\.micro_burst: rejected by strategy validation/);
  });

  it('rejects live mode without API keys for the selected environment', () => {
    const live = testConfig({ bot: { mode: 'live', environment: 'mainnet' } });
    expect(checkSecretsForConfig(live, testSecrets())).toHaveLength(1);
    expect(
      checkSecretsForConfig(
        live,
        testSecrets({ BINANCE_TESTNET_API_KEY: 'k', BINANCE_TESTNET_API_SECRET: 's' }),
      ),
    ).toHaveLength(1);
    expect(
      checkSecretsForConfig(live, testSecrets({ BINANCE_API_KEY: 'k', BINANCE_API_SECRET: 's' })),
    ).toEqual([]);
    const file = writeYaml('bot:\n  mode: live\nuniverse:\n  symbols: [BTCUSDT]\n');
    expect(() => loadConfig({ path: file, secrets: testSecrets() })).toThrow(
      /bot\.mode is "live" but no Binance testnet API key/,
    );
    expect(
      loadConfig({
        path: file,
        secrets: testSecrets({ BINANCE_TESTNET_API_KEY: 'k', BINANCE_TESTNET_API_SECRET: 's' }),
      }).config.bot.mode,
    ).toBe('live');
  });

  it('offline checks downgrade missing live credentials to warnings; real startup still fails', () => {
    const file = writeYaml('bot:\n  mode: live\nuniverse:\n  symbols: [BTCUSDT]\n');
    const loaded = loadConfig({ path: file, secrets: testSecrets(), secretProblems: 'warn' });
    expect(loaded.config.bot.mode).toBe('live');
    expect(loaded.warnings).toEqual([expect.stringMatching(/no Binance testnet API key/)]);
    expect(() => loadConfig({ path: file, secrets: testSecrets() })).toThrow(ConfigError);
    expect(() =>
      loadConfig({ path: file, secrets: testSecrets(), secretProblems: 'throw' }),
    ).toThrow(ConfigError);
  });

  it('testnet_faults default to off and are rejected on mainnet', () => {
    expect(testConfig().testnet_faults).toEqual({
      clock_skew_ms: 0,
      reject_next_stops: 0,
      delay_stop_confirmation_ms: 0,
      drop_market_ws_after_ms: 0,
      drop_user_stream_after_ms: 0,
    });
    expect(
      testConfig({ testnet_faults: { reject_next_stops: 1, clock_skew_ms: 2000 } }).testnet_faults,
    ).toMatchObject({ reject_next_stops: 1, clock_skew_ms: 2000 });
    const rejected = problems(() =>
      parseBotConfig({
        bot: { environment: 'mainnet' },
        universe: { symbols: ['BTCUSDT'] },
        testnet_faults: { reject_next_stops: 1, drop_user_stream_after_ms: 5000 },
      }),
    );
    expect(rejected).toEqual([
      'testnet_faults.reject_next_stops: fault injection is only allowed with bot.environment: testnet',
      'testnet_faults.drop_user_stream_after_ms: fault injection is only allowed with bot.environment: testnet',
    ]);
    // Explicit all-off values are fine on mainnet.
    expect(
      parseBotConfig({
        bot: { environment: 'mainnet' },
        universe: { symbols: ['BTCUSDT'] },
        testnet_faults: { reject_next_stops: 0 },
      }).bot.environment,
    ).toBe('mainnet');
    expect(
      problems(() =>
        parseBotConfig({ universe: { symbols: ['BTCUSDT'] }, testnet_faults: { unknown: 1 } }),
      ),
    ).toEqual(['testnet_faults: unknown key(s) "unknown"']);
  });

  it('keeps the config hash stable when no fault is active', () => {
    const base = testConfig();
    const { testnet_faults: _faults, ...withoutFaults } = base;
    const canonical = (value: unknown): string =>
      Array.isArray(value)
        ? `[${value.map(canonical).join(',')}]`
        : value && typeof value === 'object'
          ? `{${Object.keys(value)
              .sort()
              .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
              .map(
                (key) =>
                  `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
              )
              .join(',')}}`
          : JSON.stringify(value);
    // Same hash as before the section existed.
    expect(configHash(base)).toBe(
      createHash('sha256').update(canonical(withoutFaults)).digest('hex'),
    );
    expect(configHash(base)).not.toBe(
      configHash(testConfig({ testnet_faults: { clock_skew_ms: 1 } })),
    );
  });

  it('shadow and off modes need no credentials', () => {
    for (const mode of ['shadow', 'off'] as const)
      expect(checkSecretsForConfig(testConfig({ bot: { mode } }), testSecrets())).toEqual([]);
  });

  it('reports YAML syntax errors and missing files readably', () => {
    expect(() => loadConfig({ path: writeYaml('bot: [unclosed\n') })).toThrow(/YAML syntax error/);
    expect(() => loadConfig({ path: '/nonexistent/bot.yaml' })).toThrow(/cannot read file/);
  });

  it('hashes the effective config deterministically', () => {
    const a = testConfig();
    expect(configHash(a)).toBe(configHash(testConfig()));
    expect(configHash(a)).not.toBe(configHash(testConfig({ risk: { max_trades_per_day: 3 } })));
    expect(configHash(a)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('resolves --config, then BOT_CONFIG, then config/testnet.yaml', () => {
    expect(resolveConfigPath(['--config', 'x.yaml'], 'y.yaml')).toBe(path.resolve('x.yaml'));
    expect(resolveConfigPath(['--config=z.yaml'], undefined)).toBe(path.resolve('z.yaml'));
    expect(resolveConfigPath([], 'y.yaml')).toBe(path.resolve('y.yaml'));
    expect(resolveConfigPath([], undefined)).toBe(DEFAULT_CONFIG_PATH);
  });
});

describe('committed config files', () => {
  it('config/testnet.yaml is the default and is valid and safe (testnet, shadow)', () => {
    expect(DEFAULT_CONFIG_PATH).toBe(path.join(REPO_ROOT, 'config/testnet.yaml'));
    const loaded = loadConfig({ path: DEFAULT_CONFIG_PATH, secrets: testSecrets() });
    expect(loaded.config.bot).toMatchObject({ environment: 'testnet', mode: 'shadow' });
    expect(loaded.files).toEqual([
      path.join(REPO_ROOT, 'config/base.yaml'),
      path.join(REPO_ROOT, 'config/testnet.yaml'),
    ]);
  });

  it.each([
    ['bot.yaml', 'testnet.yaml'],
    ['bot.mainnet.yaml', 'mainnet.yaml'],
    ['bot.testnet-live.yaml', 'testnet-live.yaml'],
  ])(
    'deprecated alias config/%s is exactly config/%s (same effective config and hash)',
    (alias, target) => {
      const load = (name: string) =>
        loadConfig({
          path: path.join(REPO_ROOT, 'config', name),
          secrets: testSecrets(),
          secretProblems: 'warn',
        });
      const fromAlias = load(alias);
      const fromTarget = load(target);
      expect(fromAlias.config).toEqual(fromTarget.config);
      expect(fromAlias.hash).toBe(fromTarget.hash);
      expect(fromAlias.files).toEqual([
        ...(fromTarget.files ?? []),
        path.join(REPO_ROOT, 'config', alias),
      ]);
      // An alias only points at its overlay; settings belong in the overlay or the base.
      const text = fs.readFileSync(path.join(REPO_ROOT, 'config', alias), 'utf8');
      expect(
        text.split('\n').filter((line) => line.trim() && !line.trim().startsWith('#')),
      ).toEqual([`extends: ${target}`]);
    },
  );

  it('mainnet enables the read-only Telegram queries but never the actions', () => {
    const load = (name: string) =>
      loadConfig({
        path: path.join(REPO_ROOT, 'config', name),
        secrets: testSecrets(),
        secretProblems: 'warn',
      }).config.telegram;
    expect(load('mainnet.yaml')).toMatchObject({
      commands_enabled: true,
      action_commands_enabled: false,
    });
    for (const name of ['testnet.yaml', 'testnet-live.yaml', 'testnet-trend-live.yaml'])
      expect(load(name).action_commands_enabled).toBe(false);
  });

  it('every committed overlay extends base.yaml and stays small', () => {
    for (const name of [
      'testnet.yaml',
      'mainnet.yaml',
      'testnet-live.yaml',
      'testnet-trend-live.yaml',
    ]) {
      const loaded = loadConfig({
        path: path.join(REPO_ROOT, 'config', name),
        secrets: testSecrets(),
        secretProblems: 'warn',
      });
      expect(loaded.files?.[0]).toBe(path.join(REPO_ROOT, 'config/base.yaml'));
      const base = fs.readFileSync(path.join(REPO_ROOT, 'config/base.yaml'), 'utf8');
      const overlay = fs.readFileSync(path.join(REPO_ROOT, 'config', name), 'utf8');
      expect(overlay.split('\n').length).toBeLessThan(base.split('\n').length / 2);
    }
  });

  it('no committed config combines environment: mainnet with mode: live', () => {
    const dir = path.join(REPO_ROOT, 'config');
    // Every bot YAML file, loaded with its extends chain merged (base, overlays, aliases).
    // server-monitor.yaml configures the separate host monitor (src/ops/server-monitor/).
    const notBotConfigs = new Set(['server-monitor.yaml']);
    const files = fs
      .readdirSync(dir)
      .filter((name) => /\.ya?ml$/.test(name) && !notBotConfigs.has(name));
    expect(files).toEqual(
      expect.arrayContaining(['base.yaml', 'testnet.yaml', 'mainnet.yaml', 'testnet-live.yaml']),
    );
    for (const name of files) {
      const { config } = loadConfig({
        path: path.join(dir, name),
        secrets: testSecrets(),
        secretProblems: 'warn',
      });
      expect(
        config.bot.environment === 'mainnet' && config.bot.mode === 'live',
        `${name} must not be mainnet + live`,
      ).toBe(false);
      expect(
        config.bot.environment === 'mainnet' && config.strategies.trend_ensemble.mode === 'live',
        `${name} must not run trend live on mainnet`,
      ).toBe(false);
      if (config.bot.environment === 'mainnet')
        expect(Object.values(config.testnet_faults).every((value) => value === 0)).toBe(true);
    }
  });

  it('config/testnet-live.yaml is testnet + live with conservative risk and faults off', () => {
    const loaded = loadConfig({
      path: path.join(REPO_ROOT, 'config/testnet-live.yaml'),
      secrets: testSecrets(),
      secretProblems: 'warn',
    });
    const { config } = loaded;
    expect(config.bot).toMatchObject({ environment: 'testnet', mode: 'live' });
    expect(config.risk).toMatchObject({
      per_trade_pct: 0.0025,
      max_leverage: 3,
      max_open_positions: 1,
    });
    expect(config.universe.symbols).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT']);
    expect(config.telegram.enabled).toBe(true);
    expect(config.logging.to_file).toBe(true);
    expect(Object.values(config.testnet_faults).every((value) => value === 0)).toBe(true);
    // Without keys the offline check warns; real startup refuses.
    expect(loaded.warnings).toHaveLength(1);
    expect(() =>
      loadConfig({
        path: path.join(REPO_ROOT, 'config/testnet-live.yaml'),
        secrets: testSecrets(),
      }),
    ).toThrow(/no Binance testnet API key/);
    // micro-burst follows bot.mode (live): the validation kit's force-entry uses it.
    expect(microBurstRuntimeConfig(config)).toMatchObject({ enabled: true, mode: 'LIVE' });
  });

  it('config/mainnet.yaml preserves the former live values but ships in shadow mode', () => {
    const { config } = loadConfig({
      path: path.join(REPO_ROOT, 'config/mainnet.yaml'),
      secrets: testSecrets(),
    });
    expect(config.bot).toMatchObject({ environment: 'mainnet', mode: 'shadow' });
    expect(config.risk).toMatchObject({
      daily_loss_stop_pct: 0.03,
      per_trade_pct: 0.005,
      max_leverage: 5,
    });
    expect(config.universe.symbols).toHaveLength(11);
    expect(protectionConfig(config)).toMatchObject({ leverage: 20, hardStopRoe: -0.4, tpRoe: 0.5 });
    expect(config.runtime.tick_interval_ms).toBe(2000);
  });

  it('config/mainnet.yaml turns micro-burst off and keeps trend-ensemble in shadow', () => {
    const { config } = loadConfig({
      path: path.join(REPO_ROOT, 'config/mainnet.yaml'),
      secrets: testSecrets(),
    });
    expect(config.strategies.micro_burst.mode).toBe('off');
    expect(cappedStrategyMode(config.bot.mode, config.strategies.micro_burst.mode)).toBe('off');
    expect(microBurstRuntimeConfig(config)).toMatchObject({ enabled: false, mode: 'OFF' });
    expect(trendEnsembleSettings(config).mode).toBe('shadow');
  });
});

describe('config views', () => {
  it('maps bot.mode and symbol overrides to the micro-burst runtime config', () => {
    const micro = microBurstRuntimeConfig(
      testConfig({
        bot: { mode: 'live' },
        strategies: {
          micro_burst: {
            symbol_overrides: { BTCUSDT: { enabled: false, btc_conflict_threshold_bps: 25 } },
            exit_policy: { exit_max_hold_ms: 120_000 },
          },
        },
      }),
    );
    expect(micro).toMatchObject({
      enabled: true,
      mode: 'LIVE',
      symbols: {
        ETHUSDT: { enabled: true },
        BTCUSDT: { enabled: false, btcConflictThresholdBps: 25 },
      },
      exitPolicy: { contextualPolicyVersion: 'MICRO', exitMaxHoldMs: 120_000 },
      contextualRisk: {
        sizingMode: 'RISK_PER_TRADE',
        perTradePct: 0.005,
        maxLeverage: 5,
        maxConsecutiveNetLosses: 3,
        resetMode: 'OPERATOR',
      },
    });
    expect(microBurstRuntimeConfig(testConfig({ bot: { mode: 'off' } }))).toMatchObject({
      enabled: false,
      mode: 'OFF',
    });
    expect(microBurstRuntimeConfig(testConfig()).mode).toBe('SHADOW');
  });

  it('maps risk limits to camelCase', () => {
    expect(riskConfig(testConfig({ risk: { max_trades_per_day: 7, max_leverage: 3 } }))).toEqual({
      perTradePct: 0.005,
      maxLeverage: 3,
      maxOpenPositions: 1,
      maxConsecutiveLosses: 3,
      maxTradesPerDay: 7,
      minCooldownMs: 900_000,
      dailyLossStopPct: 0.03,
      maxLiquidityStress: 0.7,
      requireBrackets: true,
      feeReserveBps: 14,
      stopStressBps: 10,
    });
  });
});

describe('strategies.trend_ensemble and strategies.micro_burst.mode', () => {
  const base = { universe: { symbols: ['BTCUSDT'] } };

  it('defaults to off with the frozen U12 and 10000 USDT of paper equity', () => {
    const config = parseBotConfig(base);
    expect(config.strategies.trend_ensemble).toEqual({
      mode: 'off',
      paper_equity_usdt: 10_000,
      rebalance_delay_ms: 120_000,
      symbols: [
        'BTCUSDT',
        'ETHUSDT',
        'BNBUSDT',
        'SOLUSDT',
        'XRPUSDT',
        'ADAUSDT',
        'DOGEUSDT',
        'LINKUSDT',
        'LTCUSDT',
        'AVAXUSDT',
        'DOTUSDT',
        'TRXUSDT',
      ],
      live_capital_usdt: 1_000,
      order_type: 'market',
      limit_ioc_max_bps: 10,
      max_order_notional_usdt: 5_000,
      slice_interval_ms: 2_000,
      leverage: 2,
      max_symbol_weight: 1,
      emergency_stop_vol_multiple: 4,
      min_liquidation_distance_pct: 0.2,
      max_rebalance_passes: 3,
      unknown_order_grace_ms: 60_000,
      monitor_interval_ms: 300_000,
      test_rebalance_every_ms: 0,
      test_flip_targets_every_cycle: false,
    });
    expect(config.risk.portfolio).toEqual({ max_drawdown_pct: 0.25, daily_loss_stop_pct: 0.05 });
    expect(config.strategies.micro_burst.mode).toBeUndefined();
  });

  it('rejects mode: live on mainnet with the owner-decision message', () => {
    const found = problems(() =>
      parseBotConfig({
        universe: { symbols: ['SUIUSDT'] },
        bot: { environment: 'mainnet', mode: 'live' },
        strategies: { trend_ensemble: { mode: 'live' } },
      }),
    );
    expect(found.join('\n')).toMatch(
      /requires owner decision after shadow; see docs\/research\/PROTOCOL\.md stage 7/,
    );
    // Even under a shadow ceiling the key itself is refused on mainnet.
    expect(
      problems(() =>
        parseBotConfig({
          universe: { symbols: ['SUIUSDT'] },
          bot: { environment: 'mainnet', mode: 'shadow' },
          strategies: { trend_ensemble: { mode: 'live' } },
        }),
      ).join('\n'),
    ).toMatch(/requires owner decision/);
  });

  it('accepts mode: live on testnet, effective only under bot.mode live', () => {
    const live = parseBotConfig({
      universe: { symbols: ['SUIUSDT'] },
      bot: { environment: 'testnet', mode: 'live' },
      strategies: { trend_ensemble: { mode: 'live', live_capital_usdt: 500 } },
    });
    expect(trendEnsembleSettings(live)).toMatchObject({
      mode: 'live',
      environment: 'testnet',
      live: { capitalUsdt: 500, leverage: 2, maxDrawdownPct: 0.25 },
    });
    const capped = parseBotConfig({
      universe: { symbols: ['SUIUSDT'] },
      bot: { environment: 'testnet', mode: 'shadow' },
      strategies: { trend_ensemble: { mode: 'live' } },
    });
    expect(trendEnsembleSettings(capped).mode).toBe('shadow');
  });

  it('keeps live trend symbols out of the supervised universe', () => {
    expect(
      problems(() =>
        parseBotConfig({
          universe: { symbols: ['BTCUSDT', 'SUIUSDT'] },
          bot: { environment: 'testnet', mode: 'live' },
          strategies: { trend_ensemble: { mode: 'live' } },
        }),
      ).join('\n'),
    ).toMatch(/must not be in universe\.symbols.*BTCUSDT/);
  });

  it.each([
    ['test_rebalance_every_ms', 60_000],
    ['test_flip_targets_every_cycle', true],
  ])('%s is testnet-only', (key, value) => {
    expect(
      problems(() =>
        parseBotConfig({
          ...base,
          bot: { environment: 'mainnet' },
          strategies: { trend_ensemble: { mode: 'shadow', [key]: value } },
        }),
      ).join('\n'),
    ).toMatch(new RegExp(`${key} is only allowed with bot.environment: testnet`));
    expect(() =>
      parseBotConfig({ ...base, strategies: { trend_ensemble: { [key]: value } } }),
    ).not.toThrow();
  });

  it('rejects a test period below one minute and live leverage below the 2x gross cap', () => {
    const found = problems(() =>
      parseBotConfig({
        ...base,
        strategies: { trend_ensemble: { test_rebalance_every_ms: 1_000, leverage: 1 } },
      }),
    ).join('\n');
    expect(found).toMatch(/test_rebalance_every_ms must be 0 or >= 60000/);
    expect(found).toMatch(/leverage/);
  });

  it.each([
    ['target_vol', 0.3],
    ['max_gross_leverage', 3],
    ['rebalance_band', 0.1],
    ['rules', []],
    ['lookbacks', [10]],
  ])('cannot override the frozen parameter %s from YAML', (key, value) => {
    const found = problems(() =>
      parseBotConfig({ ...base, strategies: { trend_ensemble: { mode: 'shadow', [key]: value } } }),
    );
    expect(found.join('\n')).toMatch(new RegExp(key));
  });

  it('accepts only symbols of the frozen U12, without duplicates', () => {
    expect(
      problems(() =>
        parseBotConfig({ ...base, strategies: { trend_ensemble: { symbols: ['PEPEUSDT'] } } }),
      ).join('\n'),
    ).toMatch(/not in the frozen U12/);
    expect(
      problems(() =>
        parseBotConfig({
          ...base,
          strategies: { trend_ensemble: { symbols: ['BTCUSDT', 'BTCUSDT'] } },
        }),
      ).join('\n'),
    ).toMatch(/duplicates/);
  });

  it('uses bot.mode as a ceiling for both strategies', () => {
    expect(cappedStrategyMode('off', 'live')).toBe('off');
    expect(cappedStrategyMode('shadow', 'live')).toBe('shadow');
    expect(cappedStrategyMode('live', 'off')).toBe('off');
    expect(cappedStrategyMode('live', undefined)).toBe('live');
    const off = parseBotConfig({
      ...base,
      bot: { mode: 'off' },
      strategies: { trend_ensemble: { mode: 'shadow' } },
    });
    expect(trendEnsembleSettings(off)).toMatchObject({ mode: 'off', configuredMode: 'shadow' });
    const shadow = parseBotConfig({
      ...base,
      bot: { mode: 'live' },
      strategies: { trend_ensemble: { mode: 'shadow' }, micro_burst: { mode: 'off' } },
    });
    expect(trendEnsembleSettings(shadow).mode).toBe('shadow');
    expect(microBurstRuntimeConfig(shadow)).toMatchObject({ enabled: false, mode: 'OFF' });
  });

  it('keeps micro-burst following bot.mode when its mode is omitted', () => {
    for (const mode of ['off', 'shadow', 'live'] as const) {
      const micro = microBurstRuntimeConfig(testConfig({ bot: { mode } }));
      expect(micro.mode).toBe(mode.toUpperCase());
      expect(micro.enabled).toBe(mode !== 'off');
    }
  });

  it('ships trend_ensemble in shadow on testnet and mainnet, off on testnet-live', () => {
    const load = (name: string) =>
      loadConfig({
        path: path.join(REPO_ROOT, 'config', name),
        secrets: testSecrets(),
        secretProblems: 'warn',
      }).config;
    for (const name of ['testnet.yaml', 'mainnet.yaml']) {
      const config = load(name);
      expect(trendEnsembleSettings(config).mode).toBe('shadow');
      expect(config.strategies.trend_ensemble.symbols).toHaveLength(12);
    }
    // micro-burst follows bot.mode on testnet; off on mainnet (owner decision).
    expect(load('testnet.yaml').strategies.micro_burst.mode).toBeUndefined();
    expect(load('mainnet.yaml').strategies.micro_burst.mode).toBe('off');
    expect(trendEnsembleSettings(load('testnet-live.yaml')).mode).toBe('off');
    // Mainnet ships the trend book in SHADOW (live is refused there by the schema).
    expect(trendEnsembleSettings(load('mainnet.yaml')).mode).toBe('shadow');
  });

  it('config/testnet-trend-live.yaml runs the trend book LIVE on testnet, micro off, test cycles off', () => {
    const config = loadConfig({
      path: path.join(REPO_ROOT, 'config', 'testnet-trend-live.yaml'),
      secrets: testSecrets(),
      secretProblems: 'warn',
    }).config;
    expect(config.bot).toMatchObject({ environment: 'testnet', mode: 'live' });
    const trend = trendEnsembleSettings(config);
    expect(trend).toMatchObject({ mode: 'live', environment: 'testnet' });
    expect(trend.live).toMatchObject({ capitalUsdt: 2_000, testRebalanceEveryMs: 0 });
    expect(microBurstRuntimeConfig(config)).toMatchObject({ enabled: false, mode: 'OFF' });
    expect(config.universe.symbols.some((s) => trend.symbols.includes(s))).toBe(false);
    expect(config.runtime.data_dir).toBe('data/testnet-trend-live');
  });
});

describe('strategies.funding_xs and strategies.combo_trend_funding', () => {
  const base = { universe: { symbols: ['BTCUSDT'] } };
  const both = { trend_ensemble: { mode: 'shadow' }, funding_xs: { mode: 'shadow' } };

  it('defaults to off with the frozen U12 and 10000 USDT of paper equity', () => {
    const config = parseBotConfig(base);
    expect(config.strategies.funding_xs).toEqual({
      mode: 'off',
      paper_equity_usdt: 10_000,
      rebalance_delay_ms: 120_000,
      symbols: [
        'BTCUSDT',
        'ETHUSDT',
        'BNBUSDT',
        'SOLUSDT',
        'XRPUSDT',
        'ADAUSDT',
        'DOGEUSDT',
        'LINKUSDT',
        'LTCUSDT',
        'AVAXUSDT',
        'DOTUSDT',
        'TRXUSDT',
      ],
    });
    expect(config.strategies.combo_trend_funding).toEqual({
      mode: 'off',
      paper_equity_usdt: 10_000,
    });
    expect(config.telegram.notifications.funding_daily_summary).toBe('reports');
    expect(config.telegram.notifications.combo_daily_summary).toBe('reports');
  });

  it('rejects live for funding_xs and the combo in every environment', () => {
    for (const environment of ['testnet', 'mainnet'] as const) {
      expect(() =>
        parseBotConfig({
          ...base,
          bot: { environment, mode: 'live' },
          strategies: { funding_xs: { mode: 'live' } },
        }),
      ).toThrow(/strategies.funding_xs.mode must be off or shadow/);
      expect(() =>
        parseBotConfig({
          ...base,
          bot: { environment },
          strategies: { ...both, combo_trend_funding: { mode: 'live' } },
        }),
      ).toThrow(/combo_trend_funding.mode must be off or shadow/);
    }
  });

  it('keeps the frozen parameters out of the config', () => {
    for (const key of ['lookback_days', 'fraction', 'gross_weight', 'rebalance_band'])
      expect(() =>
        parseBotConfig({ ...base, strategies: { funding_xs: { mode: 'shadow', [key]: 1 } } }),
      ).toThrow();
    expect(() =>
      parseBotConfig({
        ...base,
        strategies: { ...both, combo_trend_funding: { mode: 'shadow', vol_lookback_days: 30 } },
      }),
    ).toThrow();
  });

  it('accepts only symbols of the study universe, without duplicates', () => {
    expect(() =>
      parseBotConfig({ ...base, strategies: { funding_xs: { symbols: ['PEPEUSDT'] } } }),
    ).toThrow(/PEPEUSDT is not in the frozen U12 universe of xs-7d-r1d/);
    expect(() =>
      parseBotConfig({ ...base, strategies: { funding_xs: { symbols: ['BTCUSDT', 'BTCUSDT'] } } }),
    ).toThrow(/duplicates/);
    const subset = parseBotConfig({
      ...base,
      strategies: { funding_xs: { symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] } },
    });
    expect(fundingXsSettings(subset).symbols).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
  });

  it('requires both sleeves for the combo', () => {
    expect(() =>
      parseBotConfig({
        ...base,
        strategies: { trend_ensemble: { mode: 'shadow' }, combo_trend_funding: { mode: 'shadow' } },
      }),
    ).toThrow(/needs both sleeves: strategies.funding_xs.mode is off/);
    expect(() =>
      parseBotConfig({
        ...base,
        strategies: {
          trend_ensemble: { mode: 'off' },
          funding_xs: { mode: 'shadow' },
          combo_trend_funding: { mode: 'shadow' },
        },
      }),
    ).toThrow(/strategies.trend_ensemble.mode is off/);
  });

  it('caps both by bot.mode and never reports live', () => {
    const live = parseBotConfig({
      ...base,
      bot: { environment: 'testnet', mode: 'live' },
      strategies: { ...both, combo_trend_funding: { mode: 'shadow' } },
    });
    expect(fundingXsSettings(live).mode).toBe('shadow');
    expect(comboTrendFundingSettings(live).mode).toBe('shadow');
    const off = parseBotConfig({
      ...base,
      bot: { mode: 'off' },
      strategies: { ...both, combo_trend_funding: { mode: 'shadow' } },
    });
    expect(fundingXsSettings(off)).toMatchObject({ mode: 'off', configuredMode: 'shadow' });
    expect(comboTrendFundingSettings(off).mode).toBe('off');
  });

  it('ships funding_xs + combo in shadow on mainnet, funding_xs only on testnet, off elsewhere', () => {
    const load = (name: string) =>
      loadConfig({
        path: path.join(REPO_ROOT, 'config', name),
        secrets: testSecrets(),
        secretProblems: 'warn',
      }).config;
    const mainnet = load('mainnet.yaml');
    expect(fundingXsSettings(mainnet).mode).toBe('shadow');
    expect(comboTrendFundingSettings(mainnet).mode).toBe('shadow');
    expect(mainnet.strategies.funding_xs.symbols).toHaveLength(12);
    const testnet = load('testnet.yaml');
    expect(fundingXsSettings(testnet).mode).toBe('shadow');
    expect(comboTrendFundingSettings(testnet).mode).toBe('off');
    for (const name of ['testnet-live.yaml', 'testnet-trend-live.yaml']) {
      expect(fundingXsSettings(load(name)).mode).toBe('off');
      expect(comboTrendFundingSettings(load(name)).mode).toBe('off');
    }
  });
});

describe('layered config (extends)', () => {
  function writeTree(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-config-layers-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    return dir;
  }

  it('deep-merges objects and replaces arrays and scalars', () => {
    expect(
      deepMerge(
        { a: { x: 1, y: [1, 2], z: { k: 'base' } }, list: [1, 2, 3], s: 'base', keep: true },
        { a: { y: [9], z: { extra: 1 } }, list: [4], s: 'over', n: null },
      ),
    ).toEqual({
      a: { x: 1, y: [9], z: { k: 'base', extra: 1 } },
      list: [4],
      s: 'over',
      keep: true,
      n: null,
    });
  });

  it('merges an overlay over its base (relative path, chain of three)', () => {
    const dir = writeTree({
      'base.yaml': [
        'universe: { symbols: [BTCUSDT, ETHUSDT] }',
        'risk: { max_trades_per_day: 7, max_leverage: 4 }',
        'diagnostics: { port: 8010 }',
      ].join('\n'),
      'envs/mid.yaml': ['extends: ../base.yaml', 'risk: { max_leverage: 2 }'].join('\n'),
      'envs/leaf.yaml': [
        'extends: mid.yaml',
        'universe: { symbols: [SOLUSDT] }',
        'diagnostics: { port: 9000 }',
      ].join('\n'),
    });
    const loaded = loadConfig({ path: path.join(dir, 'envs/leaf.yaml') });
    expect(loaded.config.universe.symbols).toEqual(['SOLUSDT']);
    expect(loaded.config.risk).toMatchObject({ max_trades_per_day: 7, max_leverage: 2 });
    expect(loaded.config.diagnostics.port).toBe(9000);
    expect(loaded.files).toEqual([
      path.join(dir, 'base.yaml'),
      path.join(dir, 'envs/mid.yaml'),
      path.join(dir, 'envs/leaf.yaml'),
    ]);
    expect(loaded.config).not.toHaveProperty('extends');
  });

  it('hashes the merged effective config: identical results hash identically', () => {
    const dir = writeTree({
      'base.yaml': 'universe: { symbols: [BTCUSDT] }\nrisk: { max_trades_per_day: 7 }\n',
      'overlay.yaml': 'extends: base.yaml\nbot: { environment: testnet }\n',
      'flat.yaml':
        'bot: { environment: testnet }\nuniverse: { symbols: [BTCUSDT] }\nrisk: { max_trades_per_day: 7 }\n',
      'other.yaml': 'extends: base.yaml\nrisk: { max_trades_per_day: 8 }\n',
    });
    const hash = (name: string) => loadConfig({ path: path.join(dir, name) }).hash;
    expect(hash('overlay.yaml')).toBe(hash('flat.yaml'));
    expect(hash('other.yaml')).not.toBe(hash('overlay.yaml'));
  });

  it('rejects cycles, including a file that extends itself', () => {
    const dir = writeTree({
      'a.yaml': 'extends: b.yaml\n',
      'b.yaml': 'extends: c.yaml\n',
      'c.yaml': 'extends: a.yaml\n',
      'self.yaml': 'extends: ./self.yaml\n',
    });
    expect(problems(() => loadConfig({ path: path.join(dir, 'a.yaml') })).join('\n')).toMatch(
      /extends: cycle detected \(.*a\.yaml -> .*b\.yaml -> .*c\.yaml -> .*a\.yaml\)/,
    );
    expect(problems(() => loadConfig({ path: path.join(dir, 'self.yaml') })).join('\n')).toMatch(
      /cycle detected/,
    );
  });

  it('reports a missing base and names the file that extends it', () => {
    const dir = writeTree({ 'overlay.yaml': 'extends: nope.yaml\n' });
    expect(() => loadConfig({ path: path.join(dir, 'overlay.yaml') })).toThrow(
      /nope\.yaml[\s\S]*cannot read file \(extended by .*overlay\.yaml\)/,
    );
  });

  it('rejects a malformed or absolute extends and a non-mapping document', () => {
    const dir = writeTree({
      'number.yaml': 'extends: 3\n',
      'absolute.yaml': 'extends: /etc/bot.yaml\n',
      'list.yaml': '- a\n- b\n',
    });
    const message = (name: string) =>
      problems(() => loadConfig({ path: path.join(dir, name) })).join('\n');
    expect(message('number.yaml')).toMatch(/extends: must be a relative path/);
    expect(message('absolute.yaml')).toMatch(/extends: must be relative/);
    expect(message('list.yaml')).toMatch(/document must be a mapping/);
  });

  it('names the file an unknown key or an invalid value came from', () => {
    const dir = writeTree({
      'base.yaml': 'universe: { symbols: [BTCUSDT] }\nrisk: { max_trades_per_dya: 3 }\n',
      'overlay.yaml': [
        'extends: base.yaml',
        'risk: { max_leverage: 0 }',
        'strategies: { micro_burst: { typo_key: 1 } }',
      ].join('\n'),
    });
    const found = problems(() => loadConfig({ path: path.join(dir, 'overlay.yaml') }));
    expect(found).toEqual(
      expect.arrayContaining([
        `risk: unknown key(s) "max_trades_per_dya" (in ${path.join(dir, 'base.yaml')})`,
        `strategies.micro_burst: unknown key(s) "typo_key" (in ${path.join(dir, 'overlay.yaml')})`,
      ]),
    );
    expect(found.find((line) => line.startsWith('risk.max_leverage'))).toContain(
      `(set in ${path.join(dir, 'overlay.yaml')})`,
    );
  });

  it('exposes the merged raw document for tools that freeze a config', () => {
    const layers = resolveConfigLayers(path.join(REPO_ROOT, 'config/mainnet.yaml'));
    expect(layers.files.map((file) => path.basename(file))).toEqual(['base.yaml', 'mainnet.yaml']);
    expect(layers.raw).not.toHaveProperty('extends');
    expect(layers.origin(['protection', 'leverage'])).toBe('config/mainnet.yaml');
    expect(layers.origin(['protection', 'max_hold_ms'])).toBe('config/base.yaml');
    // The merged document is self-contained: it validates to the same config.
    expect(configHash(parseBotConfig(layers.raw))).toBe(
      loadConfig({ path: path.join(REPO_ROOT, 'config/mainnet.yaml') }).hash,
    );
  });
});
