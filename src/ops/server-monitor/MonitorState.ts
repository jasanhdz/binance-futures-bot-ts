/**
 * Persisted state of the server monitor (default
 * `~/.local/state/berzerker-monitor/state.json`): active alerts with their send times,
 * the last boot id, pm2 restart history, the day of the last heartbeat and the slow
 * readings cache. Persisting it keeps a monitor restart from re-sending every active
 * alert. The pure transitions (`reconcileAlerts`, `trackPm2Restarts`) live here too.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MonitorCondition } from './HealthRules';
import type { Pm2Process, SnapshotCache } from './HostSnapshot';

export interface AlertEntry {
  readonly key: string;
  title: string;
  message: string;
  /** First cycle in which the condition was seen (grace counts from here). */
  readonly firstSeenMs: number;
  /** Set once notified ("raised"); a resolution is sent only for raised alerts. */
  raisedAtMs?: number;
  lastSentAtMs?: number;
}

export interface Pm2Track {
  restarts: number;
  /** One timestamp per observed restart, pruned to the crash-loop window. */
  events: number[];
}

export interface MonitorState {
  version: 1;
  bootId?: string;
  alerts: Record<string, AlertEntry>;
  pm2: Record<string, Pm2Track>;
  /** UTC day (YYYY-MM-DD) of the last heartbeat sent. */
  lastHeartbeatDay?: string;
  cache: SnapshotCache;
}

export function emptyState(): MonitorState {
  return { version: 1, alerts: {}, pm2: {}, cache: {} };
}

export interface StateStore {
  /** The saved state, or null when there is none (first run) or it is unreadable. */
  load(): MonitorState | null;
  save(state: MonitorState): void;
}

export class FileStateStore implements StateStore {
  constructor(
    private readonly file: string,
    private readonly onCorrupt: (error: string) => void = () => undefined,
  ) {}

  load(): MonitorState | null {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(text) as Partial<MonitorState>;
      if (parsed.version !== 1) throw new Error(`unknown version ${String(parsed.version)}`);
      return { ...emptyState(), ...parsed, version: 1 };
    } catch (error) {
      this.onCorrupt(String(error));
      return null;
    }
  }

  /** Atomic write (temp file + rename) so a crash never leaves half a file. */
  save(state: MonitorState): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }
}

export class MemoryStateStore implements StateStore {
  constructor(public state: MonitorState | null = null) {}

  load(): MonitorState | null {
    return this.state ? (JSON.parse(JSON.stringify(this.state)) as MonitorState) : null;
  }

  save(state: MonitorState): void {
    this.state = JSON.parse(JSON.stringify(state)) as MonitorState;
  }
}

export interface AlertEvent {
  readonly kind: 'raised' | 'repeat' | 'resolved';
  readonly entry: AlertEntry;
  readonly activeForMs: number;
}

/**
 * Applies this cycle's conditions to the active alerts (mutates `alerts`): a condition is
 * raised once it held for its grace, re-sent every `repeatMs` while active, and a raised
 * alert that disappears is reported resolved. Conditions still inside their grace that
 * disappear are dropped silently.
 */
export function reconcileAlerts(
  alerts: Record<string, AlertEntry>,
  conditions: readonly MonitorCondition[],
  nowMs: number,
  options: { readonly repeatMs: number; readonly notifyResolved: boolean },
): AlertEvent[] {
  const events: AlertEvent[] = [];
  const seen = new Set<string>();
  for (const condition of conditions) {
    if (seen.has(condition.key)) continue;
    seen.add(condition.key);
    const entry = (alerts[condition.key] ??= {
      key: condition.key,
      title: condition.title,
      message: condition.message,
      firstSeenMs: nowMs,
    });
    entry.title = condition.title;
    entry.message = condition.message;
    const activeForMs = nowMs - entry.firstSeenMs;
    if (entry.raisedAtMs === undefined) {
      if (activeForMs >= (condition.graceMs ?? 0)) {
        entry.raisedAtMs = nowMs;
        entry.lastSentAtMs = nowMs;
        events.push({ kind: 'raised', entry, activeForMs });
      }
    } else if (nowMs - (entry.lastSentAtMs ?? 0) >= (condition.repeatMs ?? options.repeatMs)) {
      entry.lastSentAtMs = nowMs;
      events.push({ kind: 'repeat', entry, activeForMs });
    }
  }
  for (const [key, entry] of Object.entries(alerts)) {
    if (seen.has(key)) continue;
    delete alerts[key];
    if (entry.raisedAtMs !== undefined && options.notifyResolved)
      events.push({ kind: 'resolved', entry, activeForMs: nowMs - entry.firstSeenMs });
  }
  return events;
}

export interface RestartObservation {
  /** Restarts counted inside the window, per watched process. */
  readonly recentRestarts: Map<string, number>;
  /** Watched processes whose pm2 restart counter grew since the previous cycle. */
  readonly restarted: { readonly name: string; readonly from: number; readonly to: number }[];
}

/**
 * Follows pm2's `restart_time` counter of the watched processes (mutates `tracks`). A
 * counter that goes down (pm2 restarted, process re-created) only resets the baseline.
 */
export function trackPm2Restarts(
  tracks: Record<string, Pm2Track>,
  processes: readonly Pm2Process[],
  watched: readonly string[],
  nowMs: number,
  windowMs: number,
): RestartObservation {
  const recentRestarts = new Map<string, number>();
  const restarted: RestartObservation['restarted'] = [];
  for (const name of watched) {
    const process = processes.find((candidate) => candidate.name === name);
    const track = tracks[name];
    if (!process) {
      if (track) track.events = track.events.filter((at) => nowMs - at <= windowMs);
      if (track?.events.length) recentRestarts.set(name, track.events.length);
      continue;
    }
    if (!track) {
      tracks[name] = { restarts: process.restarts, events: [] };
      continue;
    }
    const grown = process.restarts - track.restarts;
    if (grown > 0) {
      restarted.push({ name, from: track.restarts, to: process.restarts });
      for (let index = 0; index < Math.min(grown, 100); index += 1) track.events.push(nowMs);
    }
    track.restarts = process.restarts;
    track.events = track.events.filter((at) => nowMs - at <= windowMs);
    if (track.events.length) recentRestarts.set(name, track.events.length);
  }
  return { recentRestarts, restarted };
}
