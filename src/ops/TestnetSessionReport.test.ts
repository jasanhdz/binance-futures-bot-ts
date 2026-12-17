import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../config/secrets';
import {
  evaluateSession,
  faultsSeen,
  parseLogLines,
  readLogEntries,
  type CheckResult,
} from './TestnetSessionReport';
import { REPORT_HELP, runSessionReport } from './TestnetSessionReportCli';

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function logsDir(files: Record<string, string | Buffer>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testnet-report-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files))
    fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

const statuses = (results: CheckResult[]) =>
  Object.fromEntries(results.map((r) => [r.id, r.status]));

describe('testnet session report', () => {
  it('grades a complete validation session as PASS', () => {
    const entries = parseLogLines(fixture('testnet-session-pass.jsonl'));
    const results = evaluateSession(entries, { maxUnprotectedMs: 3_000 });
    expect(statuses(results)).toEqual({
      clock_sync: 'PASS',
      prewarm: 'PASS',
      keepalive: 'PASS',
      order_params: 'PASS',
      entry_filled: 'PASS',
      stop_confirmed: 'PASS',
      user_data_events: 'PASS',
      stop_rejected: 'PASS',
      unprotected_watcher: 'PASS',
      stop_fill: 'PASS',
      ws_reconnect: 'PASS',
      restart_recovery: 'PASS',
      orphan_lock: 'PASS',
    });
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId.clock_sync.detail).toContain('skew 2000 ms injected');
    expect(byId.stop_fill.detail).toContain('ORDER_TRADE_UPDATE');
    expect(byId.ws_reconnect.detail).toContain('delays 312 ms, reopened');
    expect(faultsSeen(entries)).toEqual([
      'clock_skew_ms=2000',
      'reject_next_stops=1',
      'drop_market_ws_after_ms=60000',
    ]);
  });

  it('flags every broken item as FAIL', () => {
    const results = evaluateSession(parseLogLines(fixture('testnet-session-fail.jsonl')), {
      maxUnprotectedMs: 3_000,
    });
    expect(statuses(results)).toEqual({
      clock_sync: 'FAIL',
      prewarm: 'FAIL',
      keepalive: 'FAIL',
      order_params: 'FAIL',
      entry_filled: 'FAIL',
      stop_confirmed: 'FAIL',
      user_data_events: 'NOT-SEEN',
      stop_rejected: 'FAIL',
      unprotected_watcher: 'FAIL',
      stop_fill: 'NOT-SEEN',
      ws_reconnect: 'FAIL',
      restart_recovery: 'FAIL',
      orphan_lock: 'NOT-SEEN',
    });
  });

  it('reports NOT-SEEN for an empty log', () => {
    expect(
      evaluateSession([], { maxUnprotectedMs: 3_000 }).every((r) => r.status === 'NOT-SEEN'),
    ).toBe(true);
  });

  it('fails the clock item when the measured offset does not cancel the injected skew', () => {
    const entries = parseLogLines(
      [
        '{"ts":"2026-12-16T10:00:00.000Z","level":"warn","msg":"testnet_faults_active","ctx":{"clock_skew_ms":2000}}',
        '{"ts":"2026-12-16T10:00:01.000Z","level":"info","msg":"server_clock_synced","ctx":{"offsetMs":5}}',
      ].join('\n'),
    );
    expect(evaluateSession(entries, { maxUnprotectedMs: 3_000 })[0]).toMatchObject({
      id: 'clock_sync',
      status: 'FAIL',
    });
  });

  it('grades the skew against the sync of its own session, not the last one (testnet 2026-12)', () => {
    const entries = parseLogLines(
      [
        '{"ts":"2026-12-17T15:07:19.000Z","level":"warn","msg":"testnet_faults_active","ctx":{"clock_skew_ms":2000}}',
        '{"ts":"2026-12-17T15:07:20.000Z","level":"info","msg":"server_clock_synced","ctx":{"offsetMs":-1799}}',
        '{"ts":"2026-12-17T15:20:00.000Z","level":"warn","msg":"testnet_faults_active","ctx":{"clock_skew_ms":0}}',
        '{"ts":"2026-12-17T15:20:01.000Z","level":"info","msg":"server_clock_synced","ctx":{"offsetMs":27}}',
      ].join('\n'),
    );
    expect(evaluateSession(entries, { maxUnprotectedMs: 3_000 })[0]).toMatchObject({
      id: 'clock_sync',
      status: 'PASS',
    });
  });

  it("does not count the bot's own market closes as a stop fill (testnet 2026-12)", () => {
    const own = [
      '{"ts":"2026-12-17T15:23:34.000Z","level":"info","msg":"order_params_formatted","ctx":{"kind":"MARKET_CLOSE","symbol":"ETHUSDT","quantity":"0.915"}}',
      '{"ts":"2026-12-17T15:23:35.000Z","level":"info","msg":"account_event_supervision_requested","ctx":{"symbol":"ETHUSDT","kind":"PROTECTIVE_FILL","source":"ORDER_TRADE_UPDATE","conditional":false,"clientOrderId":"bot_cl_0123456789abcdef0123456789"}}',
      '{"ts":"2026-12-17T15:23:35.100Z","level":"info","msg":"account_event_supervision_requested","ctx":{"symbol":"ETHUSDT","kind":"POSITION_CLOSED"}}',
      // Legacy line without the order fields.
      '{"ts":"2026-12-17T15:23:35.200Z","level":"info","msg":"account_event_supervision_requested","ctx":{"symbol":"ETHUSDT","kind":"PROTECTIVE_FILL"}}',
    ];
    const stopFill = (lines: string[]) =>
      evaluateSession(parseLogLines(lines.join('\n')), { maxUnprotectedMs: 3_000 }).find(
        (r) => r.id === 'stop_fill',
      );
    expect(stopFill(own)?.status).toBe('NOT-SEEN');
    expect(
      stopFill([
        ...own,
        '{"ts":"2026-12-17T16:00:00.000Z","level":"info","msg":"account_event_supervision_requested","ctx":{"symbol":"BTCUSDT","kind":"PROTECTIVE_FILL","source":"ALGO_UPDATE","conditional":true,"clientOrderId":"bot_sl_0123456789abcdef0123456789ab"}}',
      ]),
    ).toMatchObject({ status: 'PASS', detail: 'BTCUSDT via ALGO_UPDATE' });
    expect(
      stopFill([
        '{"ts":"2026-12-17T16:00:00.000Z","level":"info","msg":"account_event_supervision_requested","ctx":{"symbol":"BTCUSDT","kind":"POSITION_CLOSED"}}',
      ]),
    ).toMatchObject({ status: 'PASS', detail: 'BTCUSDT via ACCOUNT_UPDATE (position closed)' });
  });

  it('reads day files (plain and gzip) read-only and applies --since', () => {
    const pass = fixture('testnet-session-pass.jsonl');
    const dir = logsDir({
      'history-2026-12-16.log': pass,
      'history-2026-12-15.log.gz': zlib.gzipSync(
        '{"ts":"2026-12-15T10:00:00.000Z","level":"info","msg":"server_clock_synced","ctx":{"offsetMs":1}}\n',
      ),
      'unrelated.txt': 'ignored',
    });
    const before = fs.statSync(path.join(dir, 'history-2026-12-16.log')).mtimeMs;
    expect(readLogEntries(dir)).toHaveLength(parseLogLines(pass).length + 1);
    const since = readLogEntries(dir, Date.parse('2026-12-16T10:00:00Z'));
    expect(since[0].msg).toBe('testnet_faults_active');
    expect(since.every((entry) => entry.atMs >= Date.parse('2026-12-16T10:00:00Z'))).toBe(true);
    expect(fs.statSync(path.join(dir, 'history-2026-12-16.log')).mtimeMs).toBe(before);
    expect(readLogEntries(path.join(dir, 'missing'))).toEqual([]);
  });

  it('CLI prints the table from logging.dir and fails on FAIL items', () => {
    const config = path.join(REPO_ROOT, 'config/bot.testnet-live.yaml');
    const good = logsDir({ 'history-2026-12-16.log': fixture('testnet-session-pass.jsonl') });
    const report = runSessionReport([
      '--config',
      config,
      '--logs-dir',
      good,
      '--since',
      '2026-12-16T10:00:00Z',
    ]);
    expect(report.failed).toBe(false);
    expect(report.text).toContain('PASS 13  FAIL 0  NOT-SEEN 0');
    expect(report.text).toContain('Fault injection seen: clock_skew_ms=2000');
    const bad = logsDir({ 'history-2026-12-16.log': fixture('testnet-session-fail.jsonl') });
    expect(runSessionReport(['--config', config, '--logs-dir', bad]).failed).toBe(true);
    expect(() => runSessionReport(['--config', config, '--since', 'yesterday'])).toThrow(
      /--since must be an ISO/,
    );
    expect(REPORT_HELP).toContain('--since <ISO>');
  });
});
