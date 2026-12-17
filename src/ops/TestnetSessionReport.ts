/**
 * Testnet validation session report (docs/TESTNET_VALIDATION.md).
 *
 * Reads the bot's JSON log lines (`<logging.dir>/history-YYYY-MM-DD.log`, read-only)
 * and grades each checklist item of the live execution path as PASS, FAIL or
 * NOT-SEEN from the structured events the runtime emits. Pure: file access lives
 * in TestnetSessionReportCli.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export interface LogEntry {
  ts: string;
  atMs: number;
  level: string;
  msg: string;
  ctx: Record<string, any>;
}

export type CheckStatus = 'PASS' | 'FAIL' | 'NOT-SEEN';

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  /** Session of docs/TESTNET_VALIDATION.md that exercises the item. */
  session: number;
}

export interface ReportSettings {
  /** `execution.max_unprotected_ms`. */
  maxUnprotectedMs: number;
  /** Extra time tolerated after max_unprotected_ms (watcher poll + close latency). */
  unprotectedToleranceMs?: number;
}

const PLAIN_DECIMAL = /^\d+(\.\d+)?$/;

/** Parses JSON log lines; non-JSON lines (pretty console copies, partial writes) are skipped. */
export function parseLogLines(text: string): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const value = JSON.parse(trimmed) as {
        ts?: unknown;
        level?: unknown;
        msg?: unknown;
        ctx?: unknown;
      };
      if (typeof value.ts !== 'string' || typeof value.msg !== 'string') continue;
      const atMs = Date.parse(value.ts);
      if (!Number.isFinite(atMs)) continue;
      entries.push({
        ts: value.ts,
        atMs,
        level: typeof value.level === 'string' ? value.level : 'info',
        msg: value.msg,
        ctx: value.ctx && typeof value.ctx === 'object' ? (value.ctx as Record<string, any>) : {},
      });
    } catch {
      /* not a JSON log line */
    }
  }
  return entries;
}

/** Reads every history-*.log(.gz) under `logsDir` (read-only), sorted by time, from `sinceMs`. */
export function readLogEntries(logsDir: string, sinceMs?: number): LogEntry[] {
  if (!fs.existsSync(logsDir)) return [];
  const files = fs
    .readdirSync(logsDir)
    .filter((name) => /^history-\d{4}-\d{2}-\d{2}\.log(\.gz)?$/.test(name))
    .filter((name) => {
      if (sinceMs === undefined) return true;
      // A day file can only hold lines of that UTC day.
      const dayEnd = Date.parse(`${name.slice(8, 18)}T00:00:00Z`) + 86_400_000;
      return !Number.isFinite(dayEnd) || dayEnd > sinceMs;
    })
    .sort();
  const entries: LogEntry[] = [];
  for (const name of files) {
    const raw = fs.readFileSync(path.join(logsDir, name));
    const text = name.endsWith('.gz')
      ? zlib.gunzipSync(raw).toString('utf8')
      : raw.toString('utf8');
    entries.push(...parseLogLines(text));
  }
  return entries
    .filter((entry) => sinceMs === undefined || entry.atMs >= sinceMs)
    .sort((a, b) => a.atMs - b.atMs);
}

const byMsg = (entries: LogEntry[], ...messages: string[]) =>
  entries.filter((entry) => messages.includes(entry.msg));

const result = (
  id: string,
  session: number,
  title: string,
  status: CheckStatus,
  detail: string,
): CheckResult => ({ id, session, title, status, detail });

function clockCheck(entries: LogEntry[]): CheckResult {
  const title = 'Clock sync: server offset measured and applied';
  const synced = byMsg(entries, 'server_clock_synced');
  const failed = byMsg(entries, 'server_clock_sync_failed');
  if (!synced.length)
    return result(
      'clock_sync',
      1,
      title,
      failed.length ? 'FAIL' : 'NOT-SEEN',
      failed.length ? `${failed.length} sync failure(s), no successful sync` : '',
    );
  const offsets = synced.map((entry) => Number(entry.ctx.offsetMs));
  // Grade the skew against the sync of the same session (the first one after the
  // faults banner, before the next banner), not the last sync of the whole window: a
  // later session without skew would otherwise turn a PASS into a FAIL.
  const banners = byMsg(entries, 'testnet_faults_active');
  const skewed = banners.filter((entry) => {
    const value = Number(entry.ctx.clock_skew_ms);
    return Number.isFinite(value) && value !== 0;
  });
  const skewBanner = skewed.at(-1);
  const skew = skewBanner ? Number(skewBanner.ctx.clock_skew_ms) : undefined;
  if (skewBanner && skew !== undefined) {
    const nextBanner = banners.find((entry) => entry.atMs > skewBanner.atMs);
    const sessionSync = synced.find(
      (entry) => entry.atMs >= skewBanner.atMs && (!nextBanner || entry.atMs < nextBanner.atMs),
    );
    const measured = sessionSync ? Number(sessionSync.ctx.offsetMs) : undefined;
    if (measured === undefined || Math.abs(measured + skew) > 1_000)
      return result(
        'clock_sync',
        1,
        title,
        'FAIL',
        measured === undefined
          ? `clock_skew_ms=${skew} but no sync was measured in that session`
          : `clock_skew_ms=${skew} but that session measured ${measured} ms (expected about ${-skew})`,
      );
  }
  const timestampErrors = entries.filter(
    (entry) =>
      entry.ctx.code === -1021 || /-1021\b/.test(String(entry.ctx.error ?? entry.ctx.err ?? '')),
  ).length;
  return result(
    'clock_sync',
    1,
    title,
    timestampErrors ? 'FAIL' : 'PASS',
    `offsets ${offsets.join(', ')} ms` +
      (skew !== undefined ? ` (skew ${skew} ms injected)` : '') +
      (timestampErrors ? `; ${timestampErrors} line(s) with -1021` : ''),
  );
}

function prewarmCheck(entries: LogEntry[]): CheckResult {
  const title = 'Pre-warm: one-way mode, ISOLATED margin, leverage/metadata cache';
  const failed = byMsg(entries, 'binance_prewarm_step_failed');
  const done = byMsg(entries, 'binance_prewarm_completed');
  if (failed.length)
    return result(
      'prewarm',
      1,
      title,
      'FAIL',
      `failed steps: ${[...new Set(failed.map((entry) => entry.ctx.step))].join(', ')}`,
    );
  if (!done.length) return result('prewarm', 1, title, 'NOT-SEEN', '');
  const crossWithPosition = byMsg(entries, 'binance_prewarm_cross_margin_with_open_position');
  return result(
    'prewarm',
    1,
    title,
    crossWithPosition.length ? 'FAIL' : 'PASS',
    `leverage ${JSON.stringify(done.at(-1)!.ctx.leverage ?? {})}` +
      (byMsg(entries, 'binance_position_mode_set_one_way').length ? '; switched to one-way' : '') +
      (crossWithPosition.length ? '; CROSSED margin left on a symbol with a position' : ''),
  );
}

function orderParamsCheck(entries: LogEntry[]): CheckResult {
  const title = 'Order params formatted as plain decimals (no exponent)';
  const formatted = byMsg(entries, 'order_params_formatted');
  if (!formatted.length) return result('order_params', 2, title, 'NOT-SEEN', '');
  const bad = formatted.filter((entry) =>
    ['quantity', 'triggerPrice'].some(
      (key) => entry.ctx[key] !== undefined && !PLAIN_DECIMAL.test(String(entry.ctx[key])),
    ),
  );
  return result(
    'order_params',
    2,
    title,
    bad.length ? 'FAIL' : 'PASS',
    bad.length
      ? `bad: ${bad.map((entry) => `${entry.ctx.kind} q=${entry.ctx.quantity} p=${entry.ctx.triggerPrice}`).join('; ')}`
      : `${formatted.length} order(s): ${[...new Set(formatted.map((entry) => entry.ctx.kind))].join(', ')}`,
  );
}

function entryFilledCheck(entries: LogEntry[]): CheckResult {
  const title = 'Entry filled with executedQty (RESULT response)';
  const fills = byMsg(entries, 'entry_filled');
  if (!fills.length) {
    const failures = byMsg(entries, 'order_execution_failed');
    return result(
      'entry_filled',
      2,
      title,
      failures.length ? 'FAIL' : 'NOT-SEEN',
      failures.length ? String(failures.at(-1)!.ctx.error ?? '') : '',
    );
  }
  const filled = fills.filter((entry) => Number(entry.ctx.executedQty) > 0);
  return result(
    'entry_filled',
    2,
    title,
    filled.length ? 'PASS' : 'FAIL',
    filled.length
      ? filled
          .map((entry) => `${entry.ctx.symbol} ${entry.ctx.status} qty=${entry.ctx.executedQty}`)
          .join('; ')
      : 'fills reported without executedQty',
  );
}

function stopConfirmedCheck(entries: LogEntry[]): CheckResult {
  const title = 'Protective stop placed and confirmed';
  const confirmed = byMsg(entries, 'initial_stop_confirmed', 'initial_stop_confirmed_by_watcher');
  if (confirmed.length)
    return result(
      'stop_confirmed',
      2,
      title,
      'PASS',
      confirmed
        .map(
          (entry) =>
            `${entry.ctx.symbol} ${entry.msg === 'initial_stop_confirmed' ? 'direct' : 'by watcher'} ` +
            `${entry.ctx.unprotectedMs ?? '?'} ms`,
        )
        .join('; '),
    );
  const opened = byMsg(entries, 'micro_burst_live_entry_opened');
  return result(
    'stop_confirmed',
    2,
    title,
    opened.length ? 'FAIL' : 'NOT-SEEN',
    opened.length ? 'entry opened without a stop confirmation event' : '',
  );
}

function closingEvents(entries: LogEntry[], reason: (detail: string) => boolean) {
  return byMsg(entries, 'micro_burst_unprotected_position_closing').filter((entry) =>
    reason(String(entry.ctx.reasonDetail ?? '')),
  );
}

function closedAfter(entries: LogEntry[], closing: LogEntry): LogEntry | undefined {
  return entries.find(
    (entry) =>
      entry.atMs >= closing.atMs &&
      entry.ctx.symbol === closing.ctx.symbol &&
      ['micro_burst_unprotected_position_closed', 'micro_burst_unprotected_close_pending'].includes(
        entry.msg,
      ),
  );
}

function stopRejectedCheck(entries: LogEntry[]): CheckResult {
  const title = '-2021 stop rejection: immediate close + symbol block';
  const closing = closingEvents(entries, (detail) => detail.startsWith('STOP_REJECTED_'));
  if (!closing.length) return result('stop_rejected', 3, title, 'NOT-SEEN', '');
  const last = closing.at(-1)!;
  const outcome = closedAfter(entries, last);
  const ok =
    outcome?.msg === 'micro_burst_unprotected_position_closed' &&
    Number(last.ctx.blockedUntil) > last.atMs;
  return result(
    'stop_rejected',
    3,
    title,
    ok ? 'PASS' : 'FAIL',
    `${last.ctx.symbol} ${last.ctx.reasonDetail}; ` +
      (outcome
        ? `${outcome.msg === 'micro_burst_unprotected_position_closed' ? 'closed' : 'close PENDING'} after ${outcome.atMs - last.atMs} ms`
        : 'no close outcome logged') +
      (Number(last.ctx.blockedUntil) > 0
        ? `; blocked until ${new Date(Number(last.ctx.blockedUntil)).toISOString()}`
        : '; no symbol block'),
  );
}

function unprotectedWatcherCheck(entries: LogEntry[], settings: ReportSettings): CheckResult {
  const title = 'Unconfirmed stop: watcher closes within max_unprotected_ms';
  const timeouts = byMsg(entries, 'initial_stop_unconfirmed_timeout');
  if (!timeouts.length) return result('unprotected_watcher', 4, title, 'NOT-SEEN', '');
  const timeout = timeouts.at(-1)!;
  const limit = settings.maxUnprotectedMs + (settings.unprotectedToleranceMs ?? 1_500);
  const unprotectedMs = Number(timeout.ctx.unprotectedMs);
  const closing = closingEvents(entries, (detail) => detail === 'STOP_UNCONFIRMED_TIMEOUT').find(
    (entry) => entry.atMs >= timeout.atMs && entry.ctx.symbol === timeout.ctx.symbol,
  );
  const outcome = closing ? closedAfter(entries, closing) : undefined;
  const ok =
    Number.isFinite(unprotectedMs) &&
    unprotectedMs <= limit &&
    outcome?.msg === 'micro_burst_unprotected_position_closed';
  return result(
    'unprotected_watcher',
    4,
    title,
    ok ? 'PASS' : 'FAIL',
    `${timeout.ctx.symbol} unprotected ${unprotectedMs} ms (limit ${settings.maxUnprotectedMs} ms); ` +
      (outcome
        ? `${outcome.msg === 'micro_burst_unprotected_position_closed' ? 'closed' : 'close PENDING'} ${outcome.atMs - timeout.atMs} ms after the timeout`
        : 'no close logged'),
  );
}

function userDataEventsCheck(entries: LogEntry[]): CheckResult {
  const title = 'User-data stream: ACCOUNT_UPDATE and ORDER_TRADE_UPDATE received';
  const types = new Set(byMsg(entries, 'user_data_event_received').map((entry) => entry.ctx.type));
  const wanted = ['ACCOUNT_UPDATE', 'ORDER_TRADE_UPDATE'];
  const seen = wanted.filter((type) => types.has(type));
  return result(
    'user_data_events',
    2,
    title,
    seen.length === wanted.length ? 'PASS' : 'NOT-SEEN',
    seen.length ? `seen: ${seen.join(', ')}` : '',
  );
}

function keepaliveCheck(entries: LogEntry[]): CheckResult {
  const title = 'listenKey keepalive';
  const ok = byMsg(entries, 'user_data_keepalive_ok');
  const failed = byMsg(entries, 'user_data_keepalive_failed');
  const lastOk = ok.at(-1)?.atMs ?? -Infinity;
  const failedAfter = failed.filter((entry) => entry.atMs > lastOk);
  if (failedAfter.length)
    return result(
      'keepalive',
      1,
      title,
      'FAIL',
      `${failedAfter.length} failure(s), last: ${failedAfter.at(-1)!.ctx.error ?? ''}`,
    );
  return result(
    'keepalive',
    1,
    title,
    ok.length ? 'PASS' : 'NOT-SEEN',
    ok.length ? `${ok.length} keepalive(s)` : '',
  );
}

function reconnectCheck(entries: LogEntry[]): CheckResult {
  const title = 'WebSocket reconnect with backoff delays';
  const streams = [
    {
      name: 'market_data',
      scheduled: 'market_data_ws_reconnect_scheduled',
      open: 'market_data_combined_ws_open',
    },
    { name: 'user_data', scheduled: 'user_data_ws_reconnect_scheduled', open: 'user_data_ws_open' },
  ];
  const details: string[] = [];
  let anySeen = false;
  let failed = false;
  for (const stream of streams) {
    const scheduled = byMsg(entries, stream.scheduled);
    if (!scheduled.length) continue;
    anySeen = true;
    const last = scheduled.at(-1)!;
    const reopened = byMsg(entries, stream.open).some((entry) => entry.atMs >= last.atMs);
    if (!reopened) failed = true;
    details.push(
      `${stream.name}: delays ${scheduled.map((entry) => entry.ctx.delayMs).join('/')} ms, ` +
        (reopened ? 'reopened' : 'NOT reopened'),
    );
  }
  const drops = byMsg(entries, 'testnet_fault_ws_dropped');
  if (drops.length) details.push(`injected drops: ${drops.map((d) => d.ctx.stream).join(', ')}`);
  return result(
    'ws_reconnect',
    6,
    title,
    !anySeen ? 'NOT-SEEN' : failed ? 'FAIL' : 'PASS',
    details.join('; '),
  );
}

/** The bot sent its own market close on `symbol` shortly before `atMs`. */
function botClosedBefore(entries: LogEntry[], symbol: string, atMs: number): boolean {
  return entries.some(
    (entry) =>
      entry.atMs <= atMs &&
      atMs - entry.atMs <= 30_000 &&
      entry.ctx.symbol === symbol &&
      ((entry.msg === 'order_params_formatted' && entry.ctx.kind === 'MARKET_CLOSE') ||
        entry.msg === 'micro_burst_unprotected_position_closing' ||
        entry.msg === 'micro_burst_exit_decision'),
  );
}

/**
 * Only a stop trigger counts: a conditional order fill (ALGO_UPDATE, or an
 * ORDER_TRADE_UPDATE of a STOP_MARKET), or a position close the bot did not cause.
 * The bot's own reduce-only MARKET_CLOSE (`bot_cl_*`) also produces PROTECTIVE_FILL /
 * POSITION_CLOSED and used to make this row pass without any stop (testnet 2026-12).
 */
function stopFillCheck(entries: LogEntry[]): CheckResult {
  const title = 'Stop fill detected (ALGO_UPDATE / ORDER_TRADE_UPDATE or ACCOUNT_UPDATE fallback)';
  const requested = byMsg(entries, 'account_event_supervision_requested').filter((entry) => {
    if (entry.ctx.kind === 'PROTECTIVE_FILL')
      return entry.ctx.conditional === undefined
        ? !String(entry.ctx.clientOrderId ?? '').startsWith('bot_cl_') &&
            entry.ctx.clientOrderId !== undefined
        : entry.ctx.conditional === true;
    return (
      entry.ctx.kind === 'POSITION_CLOSED' &&
      !botClosedBefore(entries, String(entry.ctx.symbol), entry.atMs)
    );
  });
  if (!requested.length) return result('stop_fill', 5, title, 'NOT-SEEN', '');
  const via = [
    ...new Set(
      requested.map((entry) =>
        entry.ctx.kind === 'POSITION_CLOSED'
          ? 'ACCOUNT_UPDATE (position closed)'
          : String(entry.ctx.source ?? 'ORDER_TRADE_UPDATE'),
      ),
    ),
  ];
  return result(
    'stop_fill',
    5,
    title,
    'PASS',
    `${requested.map((entry) => entry.ctx.symbol).join(', ')} via ${via.join(' + ')}`,
  );
}

function restartRecoveryCheck(entries: LogEntry[]): CheckResult {
  const title = 'Restart with an open position: position recovered';
  const unresolved = byMsg(entries, 'position_bot_position_ownership_unresolved_after_restart');
  const recovered = byMsg(entries, 'startup_open_positions').filter(
    (entry) => Number(entry.ctx.count) > 0,
  );
  if (unresolved.length)
    return result('restart_recovery', 7, title, 'FAIL', 'ownership unresolved after restart');
  if (!recovered.length) return result('restart_recovery', 7, title, 'NOT-SEEN', '');
  const last = recovered.at(-1)!;
  const positions: Array<{ symbol?: string; stopPrice?: unknown }> = Array.isArray(
    last.ctx.positions,
  )
    ? last.ctx.positions
    : [];
  const unprotected = positions.filter((position) => position.stopPrice == null);
  return result(
    'restart_recovery',
    7,
    title,
    unprotected.length ? 'FAIL' : 'PASS',
    positions
      .map((position) => `${position.symbol} stop=${position.stopPrice ?? 'NONE'}`)
      .join('; '),
  );
}

function orphanLockCheck(entries: LogEntry[]): CheckResult {
  const title = 'kill -9: startup takes over the orphan journal lock';
  const takeovers = byMsg(entries, 'journal_stale_lock_taken_over');
  return result(
    'orphan_lock',
    8,
    title,
    takeovers.length ? 'PASS' : 'NOT-SEEN',
    takeovers.length
      ? `${takeovers.length} lock(s), previous pid ${[...new Set(takeovers.map((t) => t.ctx.previousPid))].join(', ')}`
      : '',
  );
}

export function evaluateSession(entries: LogEntry[], settings: ReportSettings): CheckResult[] {
  return [
    clockCheck(entries),
    prewarmCheck(entries),
    keepaliveCheck(entries),
    orderParamsCheck(entries),
    entryFilledCheck(entries),
    stopConfirmedCheck(entries),
    userDataEventsCheck(entries),
    stopRejectedCheck(entries),
    unprotectedWatcherCheck(entries, settings),
    stopFillCheck(entries),
    reconnectCheck(entries),
    restartRecoveryCheck(entries),
    orphanLockCheck(entries),
  ];
}

export function formatReport(
  results: CheckResult[],
  meta: { logsDir: string; since?: string; lines: number; faults: string[] },
): string {
  const width = Math.max(...results.map((r) => r.title.length));
  const rows = results.map((r) =>
    `${r.status.padEnd(8)} S${r.session}  ${r.title.padEnd(width)}  ${r.detail}`.trimEnd(),
  );
  const count = (status: CheckStatus) => results.filter((r) => r.status === status).length;
  return [
    `Testnet validation report - ${meta.logsDir}`,
    `Log lines: ${meta.lines}${meta.since ? ` since ${meta.since}` : ''}`,
    ...(meta.faults.length ? [`Fault injection seen: ${meta.faults.join(', ')}`] : []),
    '',
    `${'STATUS'.padEnd(8)} SES ${'CHECK'.padEnd(width)}  DETAIL`,
    ...rows,
    '',
    `PASS ${count('PASS')}  FAIL ${count('FAIL')}  NOT-SEEN ${count('NOT-SEEN')}`,
  ].join('\n');
}

/** `key=value` faults announced by `testnet_faults_active` in the window. */
export function faultsSeen(entries: LogEntry[]): string[] {
  const seen = new Set<string>();
  for (const entry of byMsg(entries, 'testnet_faults_active'))
    for (const [key, value] of Object.entries(entry.ctx))
      if (key !== 'environment' && value !== 0) seen.add(`${key}=${String(value)}`);
  return [...seen];
}
