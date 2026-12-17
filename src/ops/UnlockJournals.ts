/**
 * Safe removal of leftover journal locks (`<data_dir>/runtime/*.jsonl.lock` and
 * `*.jsonl.lock.takeover`).
 *
 * The bot already takes over a lock whose owner is provably dead on this host. What
 * it cannot verify is a lock written under another hostname, typically a previous
 * Docker container of the same volume (the hostname changes on every recreate), or
 * a lock in an unknown format. This tool inspects every lock and removes one only
 * when it is safe:
 *
 * - no process visible on this host has the lock or its journal open (Linux
 *   `/proc/<pid>/fd`: a running bot keeps both open for its whole life);
 * - the recorded owner is not alive on this host (`kill(pid, 0)`);
 * - for a lock from another host or an unparseable one, the operator also confirms
 *   that the owner is stopped (`--confirm-owner-stopped`), because no process on
 *   another host or container can be probed from here;
 * - the lock content did not change between inspection and removal.
 *
 * Dry run by default; `--apply` removes. Journals themselves are never touched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isProcessAlive, parseJournalLock } from '../execution/ExecutionJournal';

export type LockVerdict =
  /** Owner provably gone on this host: removable. */
  | 'STALE'
  /** Another host/container wrote it, or format unknown: removable only with confirmation. */
  | 'UNVERIFIABLE'
  /** Some process on this host holds the lock or journal open: never removable. */
  | 'HELD_OPEN'
  /** Owner pid alive on this host: never removable. */
  | 'OWNER_ALIVE'
  /** Open handles cannot be checked (no /proc): never removable. */
  | 'CANNOT_CHECK_HANDLES';

export interface LockInspection {
  readonly lockPath: string;
  readonly kind: 'lock' | 'takeover';
  readonly journalPath: string;
  readonly raw: string;
  readonly owner?: { pid: number; hostname?: string; processStartedAtMs?: number };
  readonly verdict: LockVerdict;
  readonly detail: string;
  readonly holders: readonly number[];
}

export interface UnlockJournalsDeps {
  readonly hostname?: string;
  readonly selfPid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  /** Pids on this host with any of `paths` open; null when that cannot be determined. */
  readonly openHandleHolders?: (paths: readonly string[]) => number[] | null;
  readonly io?: Pick<typeof fs, 'readdirSync' | 'readFileSync' | 'unlinkSync' | 'realpathSync'>;
}

/** Linux: scans `/proc/<pid>/fd/*` symlinks. Null when /proc is unavailable. */
export function procOpenHandleHolders(
  paths: readonly string[],
  procRoot = '/proc',
): number[] | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return null;
  }
  if (!entries.includes('self')) return null;
  const targets = new Set(paths);
  const holders: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let fds: string[];
    try {
      fds = fs.readdirSync(path.join(procRoot, entry, 'fd'));
    } catch {
      continue; // gone, or another user's process (see the RUNBOOK: run as the bot's user)
    }
    for (const fd of fds) {
      try {
        if (targets.has(fs.readlinkSync(path.join(procRoot, entry, 'fd', fd)))) {
          holders.push(Number(entry));
          break;
        }
      } catch {
        // fd closed meanwhile
      }
    }
  }
  return holders;
}

function journalFor(lockPath: string): { journalPath: string; kind: 'lock' | 'takeover' } {
  if (lockPath.endsWith('.lock.takeover'))
    return { journalPath: lockPath.slice(0, -'.lock.takeover'.length), kind: 'takeover' };
  return { journalPath: lockPath.slice(0, -'.lock'.length), kind: 'lock' };
}

export function inspectJournalLocks(
  runtimeDir: string,
  deps: UnlockJournalsDeps = {},
): LockInspection[] {
  const io = deps.io ?? fs;
  let directory: string;
  let names: string[];
  try {
    directory = io.realpathSync(runtimeDir);
    names = io.readdirSync(directory) as string[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const hostname = deps.hostname ?? os.hostname();
  const alive = deps.isProcessAlive ?? isProcessAlive;
  const selfPid = deps.selfPid ?? process.pid;
  const holdersOf = deps.openHandleHolders ?? ((paths) => procOpenHandleHolders(paths));
  const lockNames = names
    .filter((name) => /\.jsonl\.lock(\.takeover)?$/.test(name))
    .sort((a, b) => a.localeCompare(b));
  return lockNames.map((name): LockInspection => {
    const lockPath = path.join(directory, name);
    const { journalPath, kind } = journalFor(lockPath);
    let raw = '';
    try {
      raw = io.readFileSync(lockPath, 'utf8') as string;
    } catch {
      // vanished or unreadable: judged as an unknown format below
    }
    const holders = holdersOf([lockPath, journalPath, `${journalPath}.lock`]);
    const base = { lockPath, kind, journalPath, raw };
    if (holders === null)
      return {
        ...base,
        verdict: 'CANNOT_CHECK_HANDLES',
        detail: 'open files cannot be listed on this system (/proc unavailable)',
        holders: [],
      };
    const others = holders.filter((pid) => pid !== selfPid);
    if (others.length)
      return {
        ...base,
        verdict: 'HELD_OPEN',
        detail: `open by pid ${others.join(', ')} on this host`,
        holders: others,
      };
    // A takeover guard has no owner record; it is safe once nothing holds the journal.
    if (kind === 'takeover')
      return { ...base, verdict: 'STALE', detail: 'orphan takeover guard', holders: [] };
    const owner = parseJournalLock(raw);
    if (!owner)
      return {
        ...base,
        verdict: 'UNVERIFIABLE',
        detail: 'empty or unknown lock format',
        holders: [],
      };
    const ownerInfo = {
      pid: owner.pid,
      ...(owner.hostname !== undefined ? { hostname: owner.hostname } : {}),
      ...(owner.processStartedAtMs !== undefined
        ? { processStartedAtMs: owner.processStartedAtMs }
        : {}),
    };
    if (owner.hostname !== undefined && owner.hostname !== hostname)
      return {
        ...base,
        owner: ownerInfo,
        verdict: 'UNVERIFIABLE',
        detail: `written on host "${owner.hostname}" (this host: "${hostname}")`,
        holders: [],
      };
    if (owner.pid !== selfPid && alive(owner.pid))
      return {
        ...base,
        owner: ownerInfo,
        verdict: 'OWNER_ALIVE',
        detail: `pid ${owner.pid} is alive on this host`,
        holders: [],
      };
    return {
      ...base,
      owner: ownerInfo,
      verdict: 'STALE',
      detail: `pid ${owner.pid} is not running on this host`,
      holders: [],
    };
  });
}

export interface UnlockOutcome {
  readonly inspection: LockInspection;
  readonly action: 'REMOVED' | 'WOULD_REMOVE' | 'KEPT' | 'CHANGED_MEANWHILE';
  readonly reason?: string;
}

export function unlockJournals(
  runtimeDir: string,
  options: { apply: boolean; confirmOwnerStopped: boolean },
  deps: UnlockJournalsDeps = {},
): UnlockOutcome[] {
  const io = deps.io ?? fs;
  const inspections = inspectJournalLocks(runtimeDir, deps);
  // Remove locks before their takeover guards so a guard never outlives a kept lock.
  const lockKept = new Set<string>();
  const outcomes: UnlockOutcome[] = [];
  const ordered = [...inspections].sort(
    (a, b) => Number(a.kind === 'takeover') - Number(b.kind === 'takeover'),
  );
  for (const inspection of ordered) {
    const removable =
      inspection.verdict === 'STALE' ||
      (inspection.verdict === 'UNVERIFIABLE' && options.confirmOwnerStopped);
    if (!removable || (inspection.kind === 'takeover' && lockKept.has(inspection.journalPath))) {
      if (inspection.kind === 'lock') lockKept.add(inspection.journalPath);
      outcomes.push({
        inspection,
        action: 'KEPT',
        reason:
          inspection.verdict === 'UNVERIFIABLE'
            ? 'needs --confirm-owner-stopped after checking that no bot uses this data_dir'
            : inspection.kind === 'takeover' && removable
              ? 'its lock is kept'
              : inspection.detail,
      });
      continue;
    }
    if (!options.apply) {
      outcomes.push({ inspection, action: 'WOULD_REMOVE' });
      continue;
    }
    let current: string | undefined;
    try {
      current = io.readFileSync(inspection.lockPath, 'utf8') as string;
    } catch {
      current = undefined;
    }
    if (current !== inspection.raw) {
      if (inspection.kind === 'lock') lockKept.add(inspection.journalPath);
      outcomes.push({ inspection, action: 'CHANGED_MEANWHILE', reason: 'lock changed; re-run' });
      continue;
    }
    io.unlinkSync(inspection.lockPath);
    outcomes.push({ inspection, action: 'REMOVED' });
  }
  return outcomes;
}

export function formatUnlockReport(
  runtimeDir: string,
  outcomes: readonly UnlockOutcome[],
  apply: boolean,
): string {
  if (!outcomes.length) return `No journal locks in ${runtimeDir}.`;
  const lines = [`Journal locks in ${runtimeDir}${apply ? '' : ' (dry run; --apply removes)'}:`];
  for (const { inspection, action, reason } of outcomes) {
    lines.push(
      `- ${path.basename(inspection.lockPath)}: ${inspection.verdict} (${inspection.detail}) -> ${action}${reason && action !== 'WOULD_REMOVE' && action !== 'REMOVED' ? `: ${reason}` : ''}`,
    );
  }
  return lines.join('\n');
}
