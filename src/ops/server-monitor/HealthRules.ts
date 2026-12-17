/**
 * Pure rules of the server monitor: a HostSnapshot (plus the little history the monitor
 * keeps, such as pm2 restarts in the window) becomes a list of alert conditions and a
 * one-line-per-area summary. Texts are in Spanish: they go to the owner's Telegram.
 */
import type { HostSnapshot, Pm2Process } from './HostSnapshot';
import type { ServerMonitorConfig } from './ServerMonitorConfig';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const GB = 1_000_000_000;

export interface MonitorCondition {
  /** Stable identity for deduplication, e.g. `DISK_USED:/`. */
  readonly key: string;
  /** Short Spanish title (also used for the "resuelto" message). */
  readonly title: string;
  readonly message: string;
  /** Must hold continuously this long before it is notified (default 0). */
  readonly graceMs?: number;
  /** Re-notification interval while active (default: config `repeat_after_min`). */
  readonly repeatMs?: number;
}

export interface RuleContext {
  /** pm2 restarts counted inside `crash_loop_window_min`, per process name. */
  readonly recentRestarts: ReadonlyMap<string, number>;
}

export function evaluateConditions(
  snapshot: HostSnapshot,
  config: ServerMonitorConfig,
  context: RuleContext,
): MonitorCondition[] {
  const conditions: MonitorCondition[] = [];
  const add = (condition: MonitorCondition) => conditions.push(condition);
  const { nowMs } = snapshot;

  for (const disk of snapshot.disks) {
    const name = disk.paths[0];
    if (disk.error || disk.totalBytes === undefined || disk.availBytes === undefined) {
      add({
        key: `DISK_UNREADABLE:${name}`,
        title: `Disco ${name} ilegible`,
        message: `No se pudo leer el uso de ${name}: ${disk.error ?? 'sin datos'}`,
      });
      continue;
    }
    const usedPct = usedPercent(disk.totalBytes, disk.availBytes);
    if (usedPct > config.disk.max_used_percent)
      add({
        key: `DISK_USED:${name}`,
        title: `Disco ${name} casi lleno`,
        message: `${diskLabel(disk.paths)}: ${pct(usedPct)} usado (máx. ${config.disk.max_used_percent} %), ${gb(disk.availBytes)} libres.`,
      });
    if (disk.availBytes < config.disk.min_free_gb * GB)
      add({
        key: `DISK_FREE:${name}`,
        title: `Poco espacio libre en ${name}`,
        message: `${diskLabel(disk.paths)}: ${gb(disk.availBytes)} libres (mín. ${config.disk.min_free_gb} GB).`,
      });
    if (disk.totalInodes && disk.freeInodes !== undefined) {
      const inodePct = usedPercent(disk.totalInodes, disk.freeInodes);
      if (inodePct > config.disk.max_inode_used_percent)
        add({
          key: `DISK_INODES:${name}`,
          title: `Inodos casi agotados en ${name}`,
          message: `${diskLabel(disk.paths)}: ${pct(inodePct)} de inodos usados (máx. ${config.disk.max_inode_used_percent} %).`,
        });
    }
  }

  const memory = snapshot.memory;
  if (memory) {
    const availPct = (memory.availableKb / memory.totalKb) * 100;
    if (availPct < config.memory.min_available_percent)
      add({
        key: 'MEM_AVAILABLE_LOW',
        title: 'Poca RAM disponible',
        message: `RAM disponible ${pct(availPct)} (${gib(memory.availableKb)} de ${gib(memory.totalKb)}; mín. ${config.memory.min_available_percent} %).`,
      });
    if (memory.swapTotalKb > 0) {
      const swapPct = ((memory.swapTotalKb - memory.swapFreeKb) / memory.swapTotalKb) * 100;
      if (swapPct > config.memory.max_swap_used_percent)
        add({
          key: 'SWAP_USED_HIGH',
          title: 'Swap muy usada',
          message: `Swap usada ${pct(swapPct)} (máx. ${config.memory.max_swap_used_percent} %).`,
        });
    }
  }

  const load = snapshot.load;
  if (load) {
    const one = load.one / load.cpus;
    const five = load.five / load.cpus;
    if (one > config.load.max_per_cpu_1m || five > config.load.max_per_cpu_5m)
      add({
        key: 'LOAD_HIGH',
        title: 'Carga alta sostenida',
        message: `Carga por CPU ${one.toFixed(2)} (1 min) / ${five.toFixed(2)} (5 min) con ${load.cpus} CPU (máx. ${config.load.max_per_cpu_1m} / ${config.load.max_per_cpu_5m}).`,
        graceMs: config.load.sustained_min * MINUTE_MS,
      });
  }

  if (snapshot.temperatureC !== null && snapshot.temperatureC > config.temperature.max_celsius)
    add({
      key: 'CPU_TEMP_HIGH',
      title: 'Temperatura de CPU alta',
      message: `Temperatura ${snapshot.temperatureC.toFixed(0)} °C (máx. ${config.temperature.max_celsius} °C).`,
      graceMs: 5 * MINUTE_MS,
    });

  const pm2 = snapshot.pm2;
  if (pm2 && !pm2.ok)
    add({
      key: 'PM2_UNAVAILABLE',
      title: 'pm2 no responde',
      message: `No se pudo leer \`pm2 jlist\`: ${truncate(pm2.error)}`,
      graceMs: 2 * MINUTE_MS,
    });
  if (pm2?.ok) {
    const byName = new Map(pm2.processes.map((process) => [process.name, process]));
    for (const name of config.pm2.expected_online) {
      const process = byName.get(name);
      if (!process || process.status !== 'online')
        add({
          key: `PM2_DOWN:${name}`,
          title: `Proceso ${name} caído`,
          message: process
            ? `pm2: ${name} está en estado "${process.status}" (reinicios: ${process.restarts}).`
            : `pm2: ${name} no existe en la lista de procesos.`,
          graceMs: config.pm2.down_grace_min * MINUTE_MS,
        });
    }
    for (const name of config.pm2.scheduled_jobs) {
      const process = byName.get(name);
      if (!process) {
        add({
          key: `PM2_JOB_MISSING:${name}`,
          title: `Tarea ${name} no programada`,
          message: `pm2: la tarea programada ${name} no existe en la lista de procesos.`,
        });
        continue;
      }
      if (jobFailedInPm2(process))
        add({
          key: `PM2_JOB_FAILED:${name}`,
          title: `Tarea ${name} falló`,
          message: `pm2: ${name} en estado "${process.status}"${process.exitCode === undefined ? '' : `, código de salida ${process.exitCode}`}. Revisa \`pm2 logs ${name}\`.`,
        });
    }
    for (const [name, restarts] of context.recentRestarts)
      if (restarts >= config.pm2.crash_loop_restarts)
        add({
          key: `PM2_CRASH_LOOP:${name}`,
          title: `${name} se reinicia en bucle`,
          message: `pm2: ${restarts} reinicios de ${name} en los últimos ${config.pm2.crash_loop_window_min} min.`,
        });
  }

  for (const job of snapshot.jobs) {
    if (job.missing) {
      add({
        key: `JOB_LOG_MISSING:${job.name}`,
        title: `Sin registro de ${job.name}`,
        message: `No existe o no se puede leer ${job.path}: no hay constancia de ninguna ejecución.`,
      });
      continue;
    }
    const finishedMs = Math.max(job.lastSuccessMs ?? -Infinity, job.lastFailureMs ?? -Infinity);
    const stuck =
      job.lastStartMs !== undefined &&
      job.lastStartMs > finishedMs &&
      nowMs - job.lastStartMs > config.job_stuck_after_h * HOUR_MS;
    const failed =
      job.lastFailureMs !== undefined && job.lastFailureMs > (job.lastSuccessMs ?? -Infinity);
    if (failed || stuck) {
      add({
        key: `JOB_FAILED:${job.name}`,
        title: `Última ejecución de ${job.name} fallida`,
        message: stuck
          ? `${job.name} empezó ${ago(nowMs, job.lastStartMs ?? nowMs)} y no terminó (${job.path}).`
          : `${job.name} terminó con código ${job.lastFailureExit} ${ago(nowMs, job.lastFailureMs ?? nowMs)} (${job.path}).`,
      });
      continue;
    }
    if (job.lastSuccessMs === undefined || nowMs - job.lastSuccessMs > job.maxAgeMs)
      add({
        key: `JOB_STALE:${job.name}`,
        title: `${job.name} sin ejecución reciente`,
        message:
          job.lastSuccessMs === undefined
            ? `${job.path} no registra ninguna ejecución correcta.`
            : `Última ejecución correcta de ${job.name} ${ago(nowMs, job.lastSuccessMs)} (máx. ${duration(job.maxAgeMs)}).`,
      });
  }

  const updates = snapshot.updates;
  if (updates) {
    const repeatMs = config.updates.repeat_after_h * HOUR_MS;
    if (updates.security !== undefined && updates.security > config.updates.max_security)
      add({
        key: 'SECURITY_UPDATES',
        title: 'Actualizaciones de seguridad pendientes',
        message: `${updates.security} actualizaciones de seguridad pendientes (${updates.total ?? '?'} en total). Instálalas con \`sudo apt upgrade\` en una parada planificada.`,
        repeatMs,
      });
    if (updates.rebootRequired)
      add({
        key: 'REBOOT_REQUIRED',
        title: 'Reinicio pendiente',
        message:
          'El sistema pide reiniciar (/var/run/reboot-required). Planifícalo con el bot parado.',
        repeatMs,
      });
  }

  if (snapshot.ntpSynchronized === false)
    add({
      key: 'NTP_NOT_SYNCED',
      title: 'Reloj sin sincronizar',
      message: 'timedatectl: NTPSynchronized=no. El bot depende de la hora para firmar y fechar.',
      graceMs: config.ntp.grace_min * MINUTE_MS,
    });

  const ready = snapshot.ready;
  if (ready && !ready.ok)
    add({
      key: 'BOT_NOT_READY',
      title: 'Bot no está listo',
      message: ready.error
        ? `${config.bot_ready.url} no responde: ${truncate(ready.error)}`
        : `${config.bot_ready.url} responde ${ready.status}${ready.failing.length ? `; fallan: ${ready.failing.join(', ')}` : ''}.`,
      graceMs: config.bot_ready.not_ready_min * MINUTE_MS,
    });

  const backup = snapshot.backup;
  if (backup?.sizeBytes !== undefined && backup.sizeBytes > config.backup.max_total_gb * GB)
    add({
      key: 'BACKUP_SIZE_HIGH',
      title: 'Backups ocupan demasiado',
      message: `${backup.root} ocupa ${gb(backup.sizeBytes)} (máx. ${config.backup.max_total_gb} GB).`,
    });
  if (
    backup?.growth24hBytes !== undefined &&
    backup.growth24hBytes > config.backup.max_growth_gb_per_day * GB
  )
    add({
      key: 'BACKUP_GROWTH_HIGH',
      title: 'Backups crecen demasiado rápido',
      message: `${backup.root} creció ${gb(backup.growth24hBytes)} en ~24 h (máx. ${config.backup.max_growth_gb_per_day} GB/día).`,
    });

  return conditions;
}

/** A cron job whose last run failed: errored, or stopped with a non-zero exit code. */
function jobFailedInPm2(process: Pm2Process): boolean {
  if (process.status === 'errored') return true;
  return process.status !== 'online' && process.exitCode !== undefined && process.exitCode !== 0;
}

/** One line per area, for the daily heartbeat and `--once`. */
export function summarizeSnapshot(
  snapshot: HostSnapshot,
  config: ServerMonitorConfig,
  activeKeys: readonly string[] = [],
): string[] {
  const { nowMs } = snapshot;
  const lines: string[] = [];
  lines.push(
    `💾 Disco: ${
      snapshot.disks
        .map((disk) =>
          disk.totalBytes === undefined || disk.availBytes === undefined
            ? `${disk.paths[0]} ilegible`
            : `${diskLabel(disk.paths)} ${pct(usedPercent(disk.totalBytes, disk.availBytes))} usado, ${gb(disk.availBytes)} libres${
                disk.totalInodes && disk.freeInodes !== undefined
                  ? `, inodos ${pct(usedPercent(disk.totalInodes, disk.freeInodes))}`
                  : ''
              }`,
        )
        .join('; ') || 'sin rutas'
    }`,
  );
  const memory = snapshot.memory;
  lines.push(
    memory
      ? `🧠 RAM: ${pct((memory.availableKb / memory.totalKb) * 100)} disponible (${gib(memory.availableKb)} de ${gib(memory.totalKb)}), swap ${
          memory.swapTotalKb > 0
            ? pct(((memory.swapTotalKb - memory.swapFreeKb) / memory.swapTotalKb) * 100)
            : 'no hay'
        }`
      : '🧠 RAM: sin datos',
  );
  const load = snapshot.load;
  const temp = snapshot.temperatureC === null ? '' : `, ${snapshot.temperatureC.toFixed(0)} °C`;
  lines.push(
    load
      ? `⚙️ Carga: ${load.one.toFixed(2)} / ${load.five.toFixed(2)} / ${load.fifteen.toFixed(2)} (${(load.five / load.cpus).toFixed(2)} por CPU a 5 min, ${load.cpus} CPU)${temp}${
          snapshot.uptimeSec === null
            ? ''
            : `, encendido hace ${duration(snapshot.uptimeSec * 1000)}`
        }`
      : `⚙️ Carga: sin datos${temp}`,
  );
  const pm2 = snapshot.pm2;
  if (pm2) {
    if (!pm2.ok) lines.push(`📋 Procesos: pm2 no responde (${truncate(pm2.error, 80)})`);
    else {
      const byName = new Map(pm2.processes.map((process) => [process.name, process]));
      const daemons = config.pm2.expected_online.map((name) => {
        const process = byName.get(name);
        return process
          ? `${name} ${process.status} (${process.restarts} reinicios)`
          : `${name} no existe`;
      });
      const jobs = config.pm2.scheduled_jobs.map((name) => {
        const process = byName.get(name);
        if (!process) return `${name} no existe`;
        return jobFailedInPm2(process) ? `${name} falló` : `${name} ok`;
      });
      lines.push(`📋 Procesos: ${[...daemons, ...jobs].join(', ')}`);
    }
  }
  if (snapshot.jobs.length)
    lines.push(
      `🗓️ Tareas: ${snapshot.jobs
        .map((job) =>
          job.missing
            ? `${job.name} sin registro`
            : job.lastSuccessMs === undefined
              ? `${job.name} sin ejecución correcta`
              : `${job.name} ok ${ago(nowMs, job.lastSuccessMs)}`,
        )
        .join(', ')}`,
    );
  const backup = snapshot.backup;
  if (backup)
    lines.push(
      `🗄️ Backups: ${backup.snapshots} ${backup.snapshots === 1 ? 'copia' : 'copias'}${
        backup.newestSnapshotMs === undefined
          ? ''
          : `, la última ${ago(nowMs, backup.newestSnapshotMs)}`
      }${backup.sizeBytes === undefined ? '' : `, ${gb(backup.sizeBytes)} en total`}${
        backup.growth24hBytes === undefined ? '' : ` (${signedGb(backup.growth24hBytes)} en 24 h)`
      }`,
    );
  const updates = snapshot.updates;
  if (updates)
    lines.push(
      `🔐 Updates: ${
        updates.source === null
          ? 'sin datos (update-notifier no instalado)'
          : `${updates.security ?? '?'} de seguridad, ${updates.total ?? '?'} en total`
      }${updates.rebootRequired ? ', reinicio pendiente' : ''}`,
    );
  if (config.ntp.enabled)
    lines.push(
      `🕒 NTP: ${
        snapshot.ntpSynchronized === null
          ? 'desconocido'
          : snapshot.ntpSynchronized
            ? 'sincronizado'
            : 'sin sincronizar'
      }`,
    );
  const ready = snapshot.ready;
  if (ready)
    lines.push(
      `🤖 Bot ready: ${
        ready.ok
          ? 'sí'
          : ready.error
            ? `no responde (${truncate(ready.error, 80)})`
            : `no (HTTP ${ready.status}${ready.failing.length ? `: ${ready.failing.join(', ')}` : ''})`
      }`,
    );
  lines.push(`🚦 Avisos activos: ${activeKeys.length ? activeKeys.join(', ') : 'ninguno'}`);
  return lines;
}

function usedPercent(total: number, free: number): number {
  return total > 0 ? ((total - free) / total) * 100 : 0;
}

function diskLabel(paths: readonly string[]): string {
  return paths.length > 1 ? `${paths[0]} (= ${paths.slice(1).join(', ')})` : paths[0];
}

function pct(value: number): string {
  return `${value.toFixed(value >= 10 ? 0 : 1)} %`;
}

function gb(bytes: number): string {
  return bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.round(bytes / 1_000_000)} MB`;
}

function signedGb(bytes: number): string {
  return `${bytes >= 0 ? '+' : '-'}${gb(Math.abs(bytes))}`;
}

function gib(kb: number): string {
  return `${(kb / 1_048_576).toFixed(1)} GiB`;
}

function truncate(text: string, max = 200): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

/** "hace 3 h" style. */
export function ago(nowMs: number, atMs: number): string {
  return `hace ${duration(nowMs - atMs)}`;
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7_200) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `${(seconds / 3_600).toFixed(1)} h`;
  return `${(seconds / 86_400).toFixed(1)} d`;
}
