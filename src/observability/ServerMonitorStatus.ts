/**
 * Read-only view of the server monitor (`ops:server-monitor`, a separate pm2 process) for
 * the bot's /health and /alerts: its persisted state file, never written here. Only raised
 * (notified) alerts count as active; conditions still inside their grace are not shown.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileStateStore } from '../ops/server-monitor/MonitorState';

export interface ServerAlertView {
  readonly key: string;
  readonly title: string;
  readonly message: string;
  readonly sinceMs: number;
}

export type ServerMonitorView =
  | { readonly status: 'disabled' | 'missing' | 'unreadable' }
  | {
      readonly status: 'ok';
      /** Last write of the state file (the monitor saves it every cycle). */
      readonly updatedAtMs: number;
      /** Raised (notified) alerts only; conditions still inside their grace are not shown. */
      readonly alerts: readonly ServerAlertView[];
    };

/** `~` / `~/x` → home directory; empty = disabled (undefined). */
export function resolveServerMonitorStateFile(
  value: string,
  home: string = os.homedir(),
): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed === '~') return home;
  return path.resolve(trimmed.startsWith('~/') ? path.join(home, trimmed.slice(2)) : trimmed);
}

export function readServerMonitorStatus(file: string | undefined): ServerMonitorView {
  if (!file) return { status: 'disabled' };
  let updatedAtMs: number;
  try {
    updatedAtMs = fs.statSync(file).mtimeMs;
  } catch {
    return { status: 'missing' };
  }
  let corrupt = false;
  const state = new FileStateStore(file, () => {
    corrupt = true;
  }).load();
  if (!state || corrupt) return { status: corrupt ? 'unreadable' : 'missing' };
  const alerts = Object.values(state.alerts ?? {})
    .filter((entry) => entry.raisedAtMs !== undefined)
    .map((entry) => ({
      key: entry.key,
      title: entry.title,
      message: entry.message,
      sinceMs: entry.firstSeenMs,
    }));
  return { status: 'ok', updatedAtMs, alerts };
}
