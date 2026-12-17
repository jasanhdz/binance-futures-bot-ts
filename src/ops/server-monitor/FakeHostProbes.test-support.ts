import type { ExecResult, FsStats, HostProbes, HttpResult } from './HostProbes';
import { parseServerMonitorConfig, type ServerMonitorConfig } from './ServerMonitorConfig';

export const T0 = Date.parse('2026-12-17T12:00:00Z');
export const GB = 1_000_000_000;
export const HOUR = 3_600_000;
export const MINUTE = 60_000;

export const MEMINFO_OK = [
  'MemTotal:       40000000 kB',
  'MemFree:         5000000 kB',
  'MemAvailable:   30000000 kB',
  'SwapTotal:       4000000 kB',
  'SwapFree:        4000000 kB',
].join('\n');

export interface FakeHost {
  now: number;
  cpus: number;
  files: Map<string, string>;
  dirs: Map<string, string[]>;
  fs: Map<string, FsStats | Error>;
  pm2: unknown[] | Error;
  ntp: string;
  ready: HttpResult;
  du: number;
  aptCheck?: string;
  execCalls: string[];
}

export function pm2Entry(
  name: string,
  status: string,
  restarts = 0,
  extra: Record<string, unknown> = {},
): unknown {
  return {
    name,
    pid: status === 'online' ? 123 : 0,
    pm2_env: { status, restart_time: restarts, SECRET_SHOULD_BE_IGNORED: 'x', ...extra },
  };
}

/** A healthy host matching the default config, mutable by the tests. */
export function fakeHost(): FakeHost {
  const backupLog = [
    '=== 2026-12-17T02:17:00Z start -> /backups/20261217T021700Z (link-dest: none)',
    'snapshot size (new data): 865M apparent; total root: 865M',
    '=== 2026-12-17T02:18:00Z done',
  ].join('\n');
  return {
    now: T0,
    cpus: 4,
    files: new Map([
      ['/proc/sys/kernel/random/boot_id', 'boot-1\n'],
      ['/proc/uptime', '3600.5 1000.0\n'],
      ['/proc/meminfo', MEMINFO_OK],
      ['/proc/loadavg', '0.50 0.40 0.30 1/100 999\n'],
      ['/sys/class/thermal/thermal_zone0/temp', '45000\n'],
      ['/sys/class/thermal/thermal_zone1/temp', '52000\n'],
      ['/home/u/backups/backup.log', backupLog],
      ['/repo/data/reports/weekly/cron.log', '=== 2026-12-14T08:00:03Z end (exit 0)\n'],
      [
        '/repo/research/data/cache/reports/monitor/cron.log',
        '=== 2026-12-03T07:17:09Z end (exit 0)\n',
      ],
    ]),
    dirs: new Map([
      ['/sys/class/thermal', ['cooling_device0', 'thermal_zone0', 'thermal_zone1']],
      ['/home/u/backups', ['20261216T021700Z', '20261217T021700Z', 'backup.log', '.backup.lock']],
    ]),
    fs: new Map<string, FsStats | Error>([
      [
        '/',
        { dev: 1, totalBytes: 1000 * GB, availBytes: 500 * GB, totalInodes: 1000, freeInodes: 900 },
      ],
      [
        '/repo',
        { dev: 1, totalBytes: 1000 * GB, availBytes: 500 * GB, totalInodes: 1000, freeInodes: 900 },
      ],
    ]),
    pm2: [
      pm2Entry('micro-burst-shadow', 'online', 2),
      pm2Entry('candidate-monitor', 'stopped', 0, { exit_code: 0, cron_restart: '17 7 3 * *' }),
      pm2Entry('bot-backup', 'stopped', 0, { exit_code: 0, cron_restart: '17 2 * * *' }),
      pm2Entry('weekly-shadow-summary', 'stopped', 0, { exit_code: 0 }),
    ],
    ntp: 'yes',
    ready: { status: 200, body: '{"ready":true,"checks":[]}' },
    du: 2 * GB,
    execCalls: [],
  };
}

export function fakeProbes(host: FakeHost): HostProbes {
  return {
    now: () => host.now,
    cpuCount: () => host.cpus,
    readText: async (file, tailBytes) => {
      const text = host.files.get(file);
      if (text === undefined) return null;
      return tailBytes === undefined ? text : text.slice(-tailBytes);
    },
    listDir: async (dir) => host.dirs.get(dir) ?? null,
    statfs: async (target) => {
      const stats = host.fs.get(target);
      if (!stats) throw new Error(`ENOENT: ${target}`);
      if (stats instanceof Error) throw stats;
      return stats;
    },
    exec: async (command, args): Promise<ExecResult> => {
      host.execCalls.push([command, ...args].join(' '));
      if (command === 'pm2')
        return host.pm2 instanceof Error
          ? { code: null, stdout: '', stderr: '', error: host.pm2.message }
          : { code: 0, stdout: JSON.stringify(host.pm2), stderr: '' };
      if (command === 'timedatectl') return { code: 0, stdout: `${host.ntp}\n`, stderr: '' };
      if (command === 'du') return { code: 0, stdout: `${host.du}\t${args[1]}\n`, stderr: '' };
      if (command.endsWith('apt-check') && host.aptCheck !== undefined)
        return { code: 0, stdout: '', stderr: host.aptCheck };
      return { code: null, stdout: '', stderr: '', error: `not found: ${command}` };
    },
    httpGet: async () => host.ready,
  };
}

export function testConfig(overrides: Record<string, unknown> = {}): ServerMonitorConfig {
  return parseServerMonitorConfig(
    {
      disk: { paths: ['/', '${repo}'] },
      backup: { root: '~/backups' },
      job_logs: [
        { name: 'bot-backup', path: '~/backups/backup.log', max_age_h: 26 },
        {
          name: 'weekly-shadow-summary',
          path: '${repo}/data/reports/weekly/cron.log',
          max_age_h: 192,
        },
        {
          name: 'candidate-monitor',
          path: '${repo}/research/data/cache/reports/monitor/cron.log',
          max_age_h: 792,
        },
      ],
      ...overrides,
    },
    { home: '/home/u', repoDir: '/repo' },
  );
}
