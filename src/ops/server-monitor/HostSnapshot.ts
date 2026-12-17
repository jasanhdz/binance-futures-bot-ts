/**
 * Collects one snapshot of the host through `HostProbes`. Parsing is done by small pure
 * functions (exported for tests); the expensive or slow-changing readings (pending
 * updates, backup-root size) are cached in `SnapshotCache`, which the monitor persists.
 */
import path from 'node:path';
import type { HostProbes } from './HostProbes';
import type { ServerMonitorConfig } from './ServerMonitorConfig';

const HOUR_MS = 3_600_000;

export interface DiskReading {
  /** Configured paths that share this filesystem (first one names it). */
  readonly paths: readonly string[];
  readonly totalBytes?: number;
  readonly availBytes?: number;
  readonly totalInodes?: number;
  readonly freeInodes?: number;
  readonly error?: string;
}

export interface MemoryReading {
  readonly totalKb: number;
  readonly availableKb: number;
  readonly swapTotalKb: number;
  readonly swapFreeKb: number;
}

export interface LoadReading {
  readonly one: number;
  readonly five: number;
  readonly fifteen: number;
  readonly cpus: number;
}

export interface Pm2Process {
  readonly name: string;
  readonly status: string;
  readonly restarts: number;
  readonly exitCode?: number;
  readonly cron?: string;
}

export type Pm2Reading =
  | { readonly ok: true; readonly processes: readonly Pm2Process[] }
  | { readonly ok: false; readonly error: string };

export interface JobLogSummary {
  readonly lastStartMs?: number;
  readonly lastSuccessMs?: number;
  readonly lastFailureMs?: number;
  readonly lastFailureExit?: number;
}

export interface JobReading extends JobLogSummary {
  readonly name: string;
  readonly path: string;
  readonly maxAgeMs: number;
  readonly missing: boolean;
}

export interface UpdatesReading {
  readonly checkedAtMs: number;
  /** Where the numbers came from; null when no update-notifier source exists. */
  readonly source: 'apt-check' | 'updates-available' | null;
  readonly total?: number;
  readonly security?: number;
  readonly rebootRequired: boolean;
}

export type ReadyReading =
  | { readonly ok: true; readonly status: number }
  | {
      readonly ok: false;
      readonly status?: number;
      readonly failing: readonly string[];
      readonly error?: string;
    };

export interface BackupReading {
  readonly root: string;
  readonly snapshots: number;
  readonly newestSnapshotMs?: number;
  readonly sizeBytes?: number;
  /** Growth over roughly the last 24 h; undefined until there is a 20 h old sample. */
  readonly growth24hBytes?: number;
}

export interface HostSnapshot {
  readonly nowMs: number;
  readonly bootId: string | null;
  readonly uptimeSec: number | null;
  readonly disks: readonly DiskReading[];
  readonly memory: MemoryReading | null;
  readonly load: LoadReading | null;
  /** Highest thermal-zone reading in °C; null when not available. */
  readonly temperatureC: number | null;
  readonly pm2: Pm2Reading | null;
  readonly jobs: readonly JobReading[];
  readonly updates: UpdatesReading | null;
  /** null = unknown (timedatectl missing or failed). */
  readonly ntpSynchronized: boolean | null;
  readonly ready: ReadyReading | null;
  readonly backup: BackupReading | null;
}

export interface SizeSample {
  readonly atMs: number;
  readonly bytes: number;
}

/** Slow readings kept between cycles (persisted with the monitor state). */
export interface SnapshotCache {
  updates?: UpdatesReading;
  backupSizes?: SizeSample[];
}

export function parseMeminfo(text: string): MemoryReading | null {
  const value = (key: string) => {
    const match = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text);
    return match ? Number(match[1]) : undefined;
  };
  const totalKb = value('MemTotal');
  const availableKb = value('MemAvailable');
  if (totalKb === undefined || availableKb === undefined) return null;
  return {
    totalKb,
    availableKb,
    swapTotalKb: value('SwapTotal') ?? 0,
    swapFreeKb: value('SwapFree') ?? 0,
  };
}

export function parseLoadavg(text: string, cpus: number): LoadReading | null {
  const [one, five, fifteen] = text.trim().split(/\s+/).slice(0, 3).map(Number);
  if (![one, five, fifteen].every(Number.isFinite)) return null;
  return { one, five, fifteen, cpus: Math.max(1, cpus) };
}

/** Parses `pm2 jlist` keeping only what the checks need (never the process env). */
export function parsePm2Jlist(text: string): Pm2Process[] {
  // pm2 may print warnings ("[PM2] ...") before the JSON array.
  const start = text.search(/^\[\s*(?:\{|\])/m);
  const parsed: unknown = JSON.parse(start >= 0 ? text.slice(start) : text);
  if (!Array.isArray(parsed)) throw new Error('pm2 jlist did not return an array');
  return parsed.map((entry: Record<string, unknown>) => {
    const env = (entry.pm2_env ?? {}) as Record<string, unknown>;
    const exitCode = typeof env.exit_code === 'number' ? env.exit_code : undefined;
    const cron = typeof env.cron_restart === 'string' ? env.cron_restart : undefined;
    return {
      name: String(entry.name ?? '?'),
      status: String(env.status ?? 'unknown'),
      restarts: typeof env.restart_time === 'number' ? env.restart_time : 0,
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(cron ? { cron } : {}),
    };
  });
}

const JOB_LINE = /^=== (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) (start|done|end \(exit (\d+)\))/;

/**
 * Reads the `=== <ISO> start` / `=== <ISO> done` (backup) and `=== <ISO> end (exit N)`
 * (weekly, monthly) markers that the repo's cron scripts write.
 */
export function parseJobLog(text: string): JobLogSummary {
  const summary: { -readonly [K in keyof JobLogSummary]: JobLogSummary[K] } = {};
  for (const line of text.split('\n')) {
    const match = JOB_LINE.exec(line);
    if (!match) continue;
    const atMs = Date.parse(match[1]);
    if (match[2] === 'start') summary.lastStartMs = atMs;
    else if (match[2] === 'done' || match[3] === '0') summary.lastSuccessMs = atMs;
    else {
      summary.lastFailureMs = atMs;
      summary.lastFailureExit = Number(match[3]);
    }
  }
  return summary;
}

/** `apt-check` prints "<updates>;<security>" on stderr. */
export function parseAptCheck(output: string): { total: number; security: number } | null {
  const match = /(\d+);(\d+)/.exec(output);
  return match ? { total: Number(match[1]), security: Number(match[2]) } : null;
}

/** `/var/lib/update-notifier/updates-available` (MOTD text, English or Spanish). */
export function parseUpdatesAvailable(text: string): { total: number; security: number } {
  const total = /(\d+)\s+(?:updates?|actualizaci)/i.exec(text);
  const security =
    /(\d+)\s+(?:of these updates (?:are|is)|de estas actualizaciones (?:son|es))[^\n]*?(?:security|seguridad)/i.exec(
      text,
    );
  return { total: total ? Number(total[1]) : 0, security: security ? Number(security[1]) : 0 };
}

/** Parses `/ready`: the names (and reasons) of the failing checks. */
export function parseReadyBody(body: string): string[] {
  try {
    const parsed = JSON.parse(body) as {
      checks?: { name?: string; ok?: boolean; reason?: string }[];
    };
    return (parsed.checks ?? [])
      .filter((check) => check.ok === false)
      .map((check) => (check.reason ? `${check.name}: ${check.reason}` : String(check.name)));
  } catch {
    return [];
  }
}

/** Snapshot directory names written by scripts/backup-data.sh: 20261217T210559Z[-n]. */
export function parseSnapshotTime(name: string): number | undefined {
  const match = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z(?:-\d+)?$/.exec(name);
  if (!match) return undefined;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s);
}

/** Growth since the newest sample that is at least 20 h old (and at most 48 h). */
export function growthOver24h(samples: readonly SizeSample[], nowMs: number): number | undefined {
  if (!samples.length) return undefined;
  const latest = samples[samples.length - 1];
  const reference = [...samples]
    .reverse()
    .find((sample) => nowMs - sample.atMs >= 20 * HOUR_MS && nowMs - sample.atMs <= 48 * HOUR_MS);
  return reference ? latest.bytes - reference.bytes : undefined;
}

export async function collectHostSnapshot(
  probes: HostProbes,
  config: ServerMonitorConfig,
  cache: SnapshotCache,
): Promise<HostSnapshot> {
  const nowMs = probes.now();
  const [bootId, uptime, meminfo, loadavg] = await Promise.all([
    probes.readText('/proc/sys/kernel/random/boot_id'),
    probes.readText('/proc/uptime'),
    probes.readText('/proc/meminfo'),
    probes.readText('/proc/loadavg'),
  ]);
  const [disks, temperatureC, pm2, jobs, updates, ntpSynchronized, ready, backup] =
    await Promise.all([
      collectDisks(probes, config.disk.paths),
      config.temperature.enabled ? collectTemperature(probes) : Promise.resolve(null),
      config.pm2.enabled ? collectPm2(probes, config.pm2.command) : Promise.resolve(null),
      collectJobs(probes, config),
      config.updates.enabled ? collectUpdates(probes, config, cache, nowMs) : Promise.resolve(null),
      config.ntp.enabled ? collectNtp(probes) : Promise.resolve(null),
      config.bot_ready.enabled ? collectReady(probes, config) : Promise.resolve(null),
      config.backup.enabled ? collectBackup(probes, config, cache, nowMs) : Promise.resolve(null),
    ]);
  const uptimeSec = uptime ? Number(uptime.trim().split(/\s+/)[0]) : NaN;
  return {
    nowMs,
    bootId: bootId?.trim() || null,
    uptimeSec: Number.isFinite(uptimeSec) ? uptimeSec : null,
    disks,
    memory: meminfo ? parseMeminfo(meminfo) : null,
    load: loadavg ? parseLoadavg(loadavg, probes.cpuCount()) : null,
    temperatureC,
    pm2,
    jobs,
    updates,
    ntpSynchronized,
    ready,
    backup,
  };
}

async function collectDisks(probes: HostProbes, paths: readonly string[]): Promise<DiskReading[]> {
  const byDev = new Map<number, { -readonly [K in keyof DiskReading]: DiskReading[K] }>();
  const readings: DiskReading[] = [];
  for (const target of paths) {
    try {
      const { dev, ...stats } = await probes.statfs(target);
      const existing = byDev.get(dev);
      if (existing) {
        existing.paths = [...existing.paths, target];
        continue;
      }
      const reading = { paths: [target], ...stats };
      byDev.set(dev, reading);
      readings.push(reading);
    } catch (error) {
      readings.push({
        paths: [target],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return readings;
}

async function collectTemperature(probes: HostProbes): Promise<number | null> {
  const base = '/sys/class/thermal';
  const zones = (await probes.listDir(base))?.filter((name) => name.startsWith('thermal_zone'));
  if (!zones?.length) return null;
  const values: number[] = [];
  for (const zone of zones) {
    const raw = await probes.readText(path.join(base, zone, 'temp'));
    const celsius = raw === null ? NaN : Number(raw.trim()) / 1000;
    if (Number.isFinite(celsius) && celsius > 0 && celsius < 150) values.push(celsius);
  }
  return values.length ? Math.max(...values) : null;
}

async function collectPm2(probes: HostProbes, command: string): Promise<Pm2Reading> {
  const result = await probes.exec(command, ['jlist'], 30_000);
  if (result.code !== 0)
    return { ok: false, error: result.error ?? `exit ${result.code}: ${result.stderr.trim()}` };
  try {
    return { ok: true, processes: parsePm2Jlist(result.stdout) };
  } catch (error) {
    return { ok: false, error: `unparseable pm2 jlist: ${String(error)}` };
  }
}

async function collectJobs(probes: HostProbes, config: ServerMonitorConfig): Promise<JobReading[]> {
  return Promise.all(
    config.job_logs.map(async (job) => {
      const text = await probes.readText(job.path, 64 * 1024);
      return {
        name: job.name,
        path: job.path,
        maxAgeMs: job.max_age_h * HOUR_MS,
        missing: text === null,
        ...(text === null ? {} : parseJobLog(text)),
      };
    }),
  );
}

async function collectUpdates(
  probes: HostProbes,
  config: ServerMonitorConfig,
  cache: SnapshotCache,
  nowMs: number,
): Promise<UpdatesReading> {
  const cached = cache.updates;
  if (cached && nowMs - cached.checkedAtMs < config.updates.check_interval_h * HOUR_MS)
    return cached;
  const rebootRequired = (await probes.readText('/var/run/reboot-required')) !== null;
  let reading: UpdatesReading = { checkedAtMs: nowMs, source: null, rebootRequired };
  const aptCheck = '/usr/lib/update-notifier/apt-check';
  if ((await probes.listDir(path.dirname(aptCheck)))?.includes('apt-check')) {
    const result = await probes.exec(aptCheck, [], 120_000);
    const counts = parseAptCheck(`${result.stderr}\n${result.stdout}`);
    if (counts) reading = { ...reading, source: 'apt-check', ...counts };
  }
  if (!reading.source) {
    const text = await probes.readText('/var/lib/update-notifier/updates-available');
    if (text !== null)
      reading = { ...reading, source: 'updates-available', ...parseUpdatesAvailable(text) };
  }
  cache.updates = reading;
  return reading;
}

async function collectNtp(probes: HostProbes): Promise<boolean | null> {
  const result = await probes.exec(
    'timedatectl',
    ['show', '-p', 'NTPSynchronized', '--value'],
    10_000,
  );
  if (result.code !== 0) return null;
  const value = result.stdout.trim().replace(/^NTPSynchronized=/, '');
  return value === 'yes' ? true : value === 'no' ? false : null;
}

async function collectReady(
  probes: HostProbes,
  config: ServerMonitorConfig,
): Promise<ReadyReading> {
  const result = await probes.httpGet(config.bot_ready.url, config.bot_ready.timeout_ms);
  if ('error' in result) return { ok: false, failing: [], error: result.error };
  if (result.status === 200) return { ok: true, status: 200 };
  return { ok: false, status: result.status, failing: parseReadyBody(result.body) };
}

async function collectBackup(
  probes: HostProbes,
  config: ServerMonitorConfig,
  cache: SnapshotCache,
  nowMs: number,
): Promise<BackupReading> {
  const root = config.backup.root;
  const times = ((await probes.listDir(root)) ?? [])
    .map(parseSnapshotTime)
    .filter((value): value is number => value !== undefined);
  const samples = (cache.backupSizes ?? []).filter((sample) => nowMs - sample.atMs <= 48 * HOUR_MS);
  const last = samples[samples.length - 1];
  if (!last || nowMs - last.atMs >= config.backup.size_check_interval_h * HOUR_MS) {
    // Hard-linked snapshots are counted once by du.
    const result = await probes.exec('du', ['-sb', root], 600_000);
    const bytes = Number(result.stdout.trim().split(/\s+/)[0]);
    if (result.code === 0 && Number.isFinite(bytes)) samples.push({ atMs: nowMs, bytes });
  }
  cache.backupSizes = samples;
  const latest = samples[samples.length - 1];
  const growth = growthOver24h(samples, nowMs);
  return {
    root,
    snapshots: times.length,
    ...(times.length ? { newestSnapshotMs: Math.max(...times) } : {}),
    ...(latest ? { sizeBytes: latest.bytes } : {}),
    ...(growth === undefined ? {} : { growth24hBytes: growth }),
  };
}
