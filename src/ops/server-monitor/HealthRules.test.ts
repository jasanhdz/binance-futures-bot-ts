import { describe, expect, it } from 'vitest';
import {
  GB,
  HOUR,
  MINUTE,
  T0,
  fakeHost,
  fakeProbes,
  pm2Entry,
  testConfig,
  type FakeHost,
} from './FakeHostProbes.test-support';
import { evaluateConditions, summarizeSnapshot } from './HealthRules';
import { collectHostSnapshot } from './HostSnapshot';

async function conditionsFor(
  mutate: (host: FakeHost) => void,
  options: { recentRestarts?: Map<string, number>; config?: Record<string, unknown> } = {},
) {
  const host = fakeHost();
  mutate(host);
  const config = testConfig(options.config);
  const snapshot = await collectHostSnapshot(fakeProbes(host), config, {});
  return evaluateConditions(snapshot, config, {
    recentRestarts: options.recentRestarts ?? new Map(),
  });
}

const keys = (conditions: { key: string }[]) => conditions.map((condition) => condition.key);

describe('evaluateConditions', () => {
  it('reports nothing on a healthy host', async () => {
    expect(await conditionsFor(() => undefined)).toEqual([]);
  });

  it('disk: used %, free GB, inodes and unreadable paths', async () => {
    const conditions = await conditionsFor((host) => {
      host.fs.set('/', {
        dev: 1,
        totalBytes: 100 * GB,
        availBytes: 5 * GB,
        totalInodes: 100,
        freeInodes: 5,
      });
      host.fs.set('/repo', new Error('EIO'));
    });
    expect(keys(conditions)).toEqual([
      'DISK_USED:/',
      'DISK_FREE:/',
      'DISK_INODES:/',
      'DISK_UNREADABLE:/repo',
    ]);
    expect(conditions[0].message).toBe('/: 95 % usado (máx. 90 %), 5.0 GB libres.');
  });

  it('memory and swap', async () => {
    const conditions = await conditionsFor((host) =>
      host.files.set(
        '/proc/meminfo',
        'MemTotal: 1000 kB\nMemAvailable: 50 kB\nSwapTotal: 100 kB\nSwapFree: 10 kB\n',
      ),
    );
    expect(keys(conditions)).toEqual(['MEM_AVAILABLE_LOW', 'SWAP_USED_HIGH']);
  });

  it('load per CPU with a sustain grace, and CPU temperature', async () => {
    const conditions = await conditionsFor((host) => {
      host.files.set('/proc/loadavg', '9.0 2.0 1.0 1/1 1\n');
      host.files.set('/sys/class/thermal/thermal_zone1/temp', '91000\n');
    });
    expect(keys(conditions)).toEqual(['LOAD_HIGH', 'CPU_TEMP_HIGH']);
    expect(conditions[0].graceMs).toBe(10 * MINUTE);
    expect(conditions[0].message).toContain('2.25 (1 min) / 0.50 (5 min) con 4 CPU');
  });

  it('pm2: daemon down or missing, scheduled job missing or failed, crash loop', async () => {
    const conditions = await conditionsFor(
      (host) => {
        host.pm2 = [
          pm2Entry('micro-burst-shadow', 'errored', 15),
          pm2Entry('candidate-monitor', 'stopped', 0, { exit_code: 1 }),
          pm2Entry('bot-backup', 'errored', 0),
        ];
      },
      { recentRestarts: new Map([['micro-burst-shadow', 4]]) },
    );
    expect(keys(conditions)).toEqual([
      'PM2_DOWN:micro-burst-shadow',
      'PM2_JOB_FAILED:candidate-monitor',
      'PM2_JOB_FAILED:bot-backup',
      'PM2_JOB_MISSING:weekly-shadow-summary',
      'PM2_CRASH_LOOP:micro-burst-shadow',
    ]);
    expect(conditions[0].graceMs).toBe(3 * MINUTE);
  });

  it('pm2 unavailable', async () => {
    const conditions = await conditionsFor((host) => {
      host.pm2 = new Error('spawn pm2 ENOENT');
    });
    expect(keys(conditions)).toEqual(['PM2_UNAVAILABLE']);
  });

  it('job logs: stale, failed, stuck and missing', async () => {
    const conditions = await conditionsFor((host) => {
      host.now = T0 + 30 * HOUR; // backup's last success (02:18) is now > 26 h old
      host.files.set(
        '/repo/data/reports/weekly/cron.log',
        '=== 2026-12-14T08:00:03Z end (exit 2)\n',
      );
      host.files.delete('/repo/research/data/cache/reports/monitor/cron.log');
    });
    expect(keys(conditions)).toEqual([
      'JOB_STALE:bot-backup',
      'JOB_FAILED:weekly-shadow-summary',
      'JOB_LOG_MISSING:candidate-monitor',
    ]);
    expect(conditions[1].message).toContain('terminó con código 2');

    const stuck = await conditionsFor((host) =>
      host.files.set(
        '/home/u/backups/backup.log',
        '=== 2026-12-16T02:18:00Z done\n=== 2026-12-17T02:17:00Z start -> x\n',
      ),
    );
    expect(keys(stuck)).toEqual(['JOB_FAILED:bot-backup']);
    expect(stuck[0].message).toContain('no terminó');
  });

  it('security updates and pending reboot repeat daily', async () => {
    const conditions = await conditionsFor((host) => {
      host.dirs.set('/usr/lib/update-notifier', ['apt-check']);
      host.aptCheck = '9;2';
      host.files.set('/var/run/reboot-required', '');
    });
    expect(keys(conditions)).toEqual(['SECURITY_UPDATES', 'REBOOT_REQUIRED']);
    expect(conditions.every((condition) => condition.repeatMs === 24 * HOUR)).toBe(true);
  });

  it('NTP not synchronized and bot not ready (with failing checks)', async () => {
    const conditions = await conditionsFor((host) => {
      host.ntp = 'no';
      host.ready = {
        status: 503,
        body: '{"checks":[{"name":"loop","ok":false,"reason":"LOOP_STALLED"}]}',
      };
    });
    expect(keys(conditions)).toEqual(['NTP_NOT_SYNCED', 'BOT_NOT_READY']);
    expect(conditions[1].message).toContain('responde 503; fallan: loop: LOOP_STALLED');
    expect(conditions[1].graceMs).toBe(10 * MINUTE);
  });

  it('backup root too big', async () => {
    const conditions = await conditionsFor((host) => {
      host.du = 150 * GB;
    });
    expect(keys(conditions)).toEqual(['BACKUP_SIZE_HIGH']);
  });

  it('disabled areas are not checked', async () => {
    const conditions = await conditionsFor(
      (host) => {
        host.ntp = 'no';
        host.pm2 = new Error('x');
        host.ready = { error: 'down' };
      },
      {
        config: { ntp: { enabled: false }, pm2: { enabled: false }, bot_ready: { enabled: false } },
      },
    );
    expect(conditions).toEqual([]);
  });
});

describe('summarizeSnapshot', () => {
  it('prints one line per area', async () => {
    const host = fakeHost();
    const config = testConfig();
    const snapshot = await collectHostSnapshot(fakeProbes(host), config, {});
    const lines = summarizeSnapshot(snapshot, config, []);
    expect(lines).toEqual([
      '💾 Disco: / (= /repo) 50 % usado, 500.0 GB libres, inodos 10 %',
      '🧠 RAM: 75 % disponible (28.6 GiB de 38.1 GiB), swap 0.0 %',
      '⚙️ Carga: 0.50 / 0.40 / 0.30 (0.10 por CPU a 5 min, 4 CPU), 52 °C, encendido hace 60 min',
      '📋 Procesos: micro-burst-shadow online (2 reinicios), candidate-monitor ok, bot-backup ok, weekly-shadow-summary ok',
      '🗓️ Tareas: bot-backup ok hace 9.7 h, weekly-shadow-summary ok hace 3.2 d, candidate-monitor ok hace 14.2 d',
      '🗄️ Backups: 2 copias, la última hace 9.7 h, 2.0 GB en total',
      '🔐 Updates: sin datos (update-notifier no instalado)',
      '🕒 NTP: sincronizado',
      '🤖 Bot ready: sí',
      '🚦 Avisos activos: ninguno',
    ]);
  });
});
