/**
 * Test-only: a data/ + logs/ tree with the legacy (layout v1) names of a real
 * production host (names taken from a directory listing; contents are synthetic).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LEGACY_SYMBOLS = [
  'ADAUSDT',
  'AVAXUSDT',
  'BNBUSDT',
  'BTCUSDT',
  'DOGEUSDT',
  'ETHUSDT',
  'LINKUSDT',
  'LTCUSDT',
  'SOLUSDT',
  'SUIUSDT',
  'XRPUSDT',
] as const;

export const LEGACY_DATES = ['2026-08-02', '2026-08-03'] as const;

/** Relative path -> content. Paths starting with `data/` or `logs/`. */
export function legacyLayoutFiles(): Record<string, string> {
  const files: Record<string, string> = {
    'data/state_PROD.json': '{"mode":"IDLE","note":"phantom-era default key"}\n',
    'data/state_PROD_AEGIS_STATE_JSON.json': JSON.stringify({
      mode: 'IDLE',
      dailyRisk: {
        dayKey: 20669,
        tradesToday: 2,
        strategyTradesToday: { AEGIS_TURBO: 1, MICRO_BURST_V1: 1 },
      },
    }),
    'data/state_PROD_AEGIS_STATE_JSON_SUIUSDT.json.bak-20260902232844': '{"mode":"IDLE"}',
    'data/state_PROD_AEGIS_STATE_JSON_ETHUSDT.json.tmp': '{"mode":"IDL',
    'data/state_PROD_PHANTOM_STATE_JSON.json': '{"mode":"IDLE","phantom":true}',
    'data/phantom_v9_ts_data.json': '{"v":9}',
    'data/orders_book.json': '{}',
    'data/signals.ndjson': '{"s":1}\n',
    'data/boot-history.json': '{"boots":[]}',
    'data/runtime/aegis_consecutive_loss_state.json':
      '{"schema_id":"aegis-consecutive-loss-state-v1","consecutive_losses":2}',
    'data/runtime/entry-mutations-binance-futures-bot-primary-production.jsonl': '{"e":1}\n',
    'data/runtime/stop-mutations-binance-futures-bot-primary-production.jsonl': '{"s":1}\n',
    'data/runtime/close-mutations-binance-futures-bot-primary-production.jsonl': '{"c":1}\n',
    'data/runtime/strategy-loss/micro_burst.json': '{"schema_id":"strategy-loss-state-v2"}',
    'data/strategy-telemetry/events-v2.jsonl': '{"t":1}\n',
    'data/trend-ensemble/state.json': '{"cash":1}',
    'logs/history-2026-12-17.log': '{"msg":"boot"}\n',
    'logs/micro-burst/prospective-exits.jsonl': '{"x":1}\n',
  };
  for (const symbol of LEGACY_SYMBOLS)
    files[`data/state_PROD_AEGIS_STATE_JSON_${symbol}.json`] = JSON.stringify({
      mode: symbol === 'BTCUSDT' ? 'LONG_RIDE' : 'IDLE',
      ...(symbol === 'BTCUSDT'
        ? {
            positionOwner: 'AEGIS',
            tradeOrigin: 'BOT',
            ownershipStatus: 'VERIFIED',
            lastStrategy: 'AEGIS_TURBO',
            lastTradeId: 'AEGIS-TURBO-BTCUSDT-20260802-101500-000',
          }
        : {}),
      symbol,
    });
  for (const date of LEGACY_DATES) {
    files[`logs/aegis/turbo_signals_${date}.jsonl`] = `{"signal":"${date}"}\n`;
    files[`logs/aegis/turbo_trade_events_${date}.jsonl`] = `{"event":"${date}"}\n`;
    files[`logs/aegis/account_snapshots_${date}.jsonl`] = `{"snapshot":"${date}"}\n`;
    files[`logs/aegis/turbo_trades_${date}.jsonl`] =
      JSON.stringify({
        trade_id: `MICRO-BURST-ETHUSDT-${date.replace(/-/g, '')}-101500-000`,
        strategy: 'MICRO_BURST',
        mode: 'MICRO_LIVE',
        status: 'CLOSED',
        closed_at: `${date}T10:30:00.000Z`,
        pnl_usdt: -1.5,
        owner: 'AEGIS',
        origin: 'BOT',
        ownership_status: 'VERIFIED',
        eligible_for_bot_metrics: true,
        exclusion_reason: null,
      }) + '\n';
  }
  return files;
}

/** Creates the legacy tree in a fresh temp dir; returns the roots. */
export function createLegacyLayout(prefix = 'legacy-layout-'): {
  root: string;
  dataDir: string;
  logsDir: string;
  files: Record<string, string>;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const files = legacyLayoutFiles();
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.mkdirSync(path.join(root, 'data', 'runtime', 'micro-net-loss'), { recursive: true });
  return { root, dataDir: path.join(root, 'data'), logsDir: path.join(root, 'logs'), files };
}

/** Every regular file under `root` as relative path -> content. */
export function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return out;
}
