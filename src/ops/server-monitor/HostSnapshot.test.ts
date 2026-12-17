import { describe, expect, it } from 'vitest';
import { GB, HOUR, T0, fakeHost, fakeProbes, testConfig } from './FakeHostProbes.test-support';
import {
  collectHostSnapshot,
  growthOver24h,
  parseAptCheck,
  parseJobLog,
  parseLoadavg,
  parseMeminfo,
  parsePm2Jlist,
  parseReadyBody,
  parseSnapshotTime,
  parseUpdatesAvailable,
  type SnapshotCache,
} from './HostSnapshot';

describe('HostSnapshot parsers', () => {
  it('parses /proc/meminfo and /proc/loadavg', () => {
    expect(
      parseMeminfo('MemTotal: 100 kB\nMemAvailable: 40 kB\nSwapTotal: 10 kB\nSwapFree: 4 kB\n'),
    ).toEqual({ totalKb: 100, availableKb: 40, swapTotalKb: 10, swapFreeKb: 4 });
    expect(parseMeminfo('garbage')).toBeNull();
    expect(parseLoadavg('1.50 0.75 0.25 2/300 4242\n', 4)).toEqual({
      one: 1.5,
      five: 0.75,
      fifteen: 0.25,
      cpus: 4,
    });
    expect(parseLoadavg('', 4)).toBeNull();
  });

  it('keeps only status, restarts, exit code and cron from pm2 jlist (never the env)', () => {
    const text = `[PM2] warning line\n${JSON.stringify([
      {
        name: 'job',
        pm2_env: {
          status: 'stopped',
          restart_time: 3,
          exit_code: 1,
          cron_restart: '0 8 * * 1',
          TOKEN: 'x',
        },
      },
    ])}`;
    expect(parsePm2Jlist(text)).toEqual([
      { name: 'job', status: 'stopped', restarts: 3, exitCode: 1, cron: '0 8 * * 1' },
    ]);
    expect(() => parsePm2Jlist('{}')).toThrow();
  });

  it('reads the start/done and end (exit N) markers of the cron scripts', () => {
    expect(
      parseJobLog(
        [
          '=== 2026-12-16T02:17:00Z start -> x',
          '=== 2026-12-16T02:18:00Z done',
          '2026-12-17T02:17:00Z another backup is running; skipping',
          '=== 2026-12-17T02:17:00Z start -> y',
        ].join('\n'),
      ),
    ).toEqual({
      lastSuccessMs: Date.parse('2026-12-16T02:18:00Z'),
      lastStartMs: Date.parse('2026-12-17T02:17:00Z'),
    });
    expect(
      parseJobLog('=== 2026-12-07T08:00:00Z end (exit 0)\n=== 2026-12-14T08:00:00Z end (exit 2)\n'),
    ).toEqual({
      lastSuccessMs: Date.parse('2026-12-07T08:00:00Z'),
      lastFailureMs: Date.parse('2026-12-14T08:00:00Z'),
      lastFailureExit: 2,
    });
  });

  it('parses apt-check, updates-available, /ready bodies and snapshot names', () => {
    expect(parseAptCheck('12;3')).toEqual({ total: 12, security: 3 });
    expect(parseAptCheck('')).toBeNull();
    expect(
      parseUpdatesAvailable(
        '\n7 updates can be applied immediately.\n2 of these updates are standard security updates.\n',
      ),
    ).toEqual({ total: 7, security: 2 });
    expect(
      parseReadyBody(
        '{"ready":false,"checks":[{"name":"loop","ok":false,"reason":"LOOP_STALLED"},{"name":"clock","ok":true}]}',
      ),
    ).toEqual(['loop: LOOP_STALLED']);
    expect(parseReadyBody('not json')).toEqual([]);
    expect(parseSnapshotTime('20261217T210559Z')).toBe(Date.parse('2026-12-17T21:05:59Z'));
    expect(parseSnapshotTime('20261217T210559Z-1')).toBe(Date.parse('2026-12-17T21:05:59Z'));
    expect(parseSnapshotTime('backup.log')).toBeUndefined();
  });

  it('computes growth against a 20-48 h old sample', () => {
    expect(growthOver24h([], T0)).toBeUndefined();
    expect(
      growthOver24h(
        [
          { atMs: T0 - 2 * HOUR, bytes: 1 },
          { atMs: T0, bytes: 5 },
        ],
        T0,
      ),
    ).toBeUndefined();
    expect(
      growthOver24h(
        [
          { atMs: T0 - 30 * HOUR, bytes: 100 },
          { atMs: T0 - 24 * HOUR, bytes: 200 },
          { atMs: T0, bytes: 500 },
        ],
        T0,
      ),
    ).toBe(300);
  });
});

describe('collectHostSnapshot', () => {
  it('reads every area from the probes and merges paths on the same filesystem', async () => {
    const host = fakeHost();
    const snapshot = await collectHostSnapshot(fakeProbes(host), testConfig(), {});
    expect(snapshot.bootId).toBe('boot-1');
    expect(snapshot.uptimeSec).toBe(3600.5);
    expect(snapshot.disks).toEqual([
      {
        paths: ['/', '/repo'],
        totalBytes: 1000 * GB,
        availBytes: 500 * GB,
        totalInodes: 1000,
        freeInodes: 900,
      },
    ]);
    expect(snapshot.temperatureC).toBe(52);
    expect(snapshot.load?.cpus).toBe(4);
    expect(snapshot.pm2).toMatchObject({ ok: true });
    expect(snapshot.ntpSynchronized).toBe(true);
    expect(snapshot.ready).toEqual({ ok: true, status: 200 });
    expect(snapshot.jobs.map((job) => [job.name, job.missing])).toEqual([
      ['bot-backup', false],
      ['weekly-shadow-summary', false],
      ['candidate-monitor', false],
    ]);
    expect(snapshot.backup).toMatchObject({
      snapshots: 2,
      newestSnapshotMs: Date.parse('2026-12-17T02:17:00Z'),
      sizeBytes: 2 * GB,
    });
    expect(snapshot.updates).toMatchObject({ source: null, rebootRequired: false });
  });

  it('reports an unreadable path and a failing pm2 without throwing', async () => {
    const host = fakeHost();
    host.fs.set('/repo', new Error('EACCES'));
    host.pm2 = new Error('spawn pm2 ENOENT');
    host.ready = { error: 'connect ECONNREFUSED 127.0.0.1:8010' };
    host.ntp = 'no';
    const snapshot = await collectHostSnapshot(fakeProbes(host), testConfig(), {});
    expect(snapshot.disks[1]).toEqual({ paths: ['/repo'], error: 'EACCES' });
    expect(snapshot.pm2).toEqual({ ok: false, error: 'spawn pm2 ENOENT' });
    expect(snapshot.ready).toEqual({
      ok: false,
      failing: [],
      error: 'connect ECONNREFUSED 127.0.0.1:8010',
    });
    expect(snapshot.ntpSynchronized).toBe(false);
  });

  it('caches pending updates for check_interval_h and the backup size for size_check_interval_h', async () => {
    const host = fakeHost();
    host.dirs.set('/usr/lib/update-notifier', ['apt-check']);
    host.aptCheck = '5;2';
    host.files.set('/var/run/reboot-required', '*** System restart required ***\n');
    const cache: SnapshotCache = {};
    const config = testConfig();
    const first = await collectHostSnapshot(fakeProbes(host), config, cache);
    expect(first.updates).toMatchObject({
      source: 'apt-check',
      total: 5,
      security: 2,
      rebootRequired: true,
    });
    host.aptCheck = '0;0';
    host.du = 3 * GB;
    host.now = T0 + HOUR;
    const second = await collectHostSnapshot(fakeProbes(host), config, cache);
    expect(second.updates?.security).toBe(2);
    expect(second.backup?.sizeBytes).toBe(2 * GB);
    expect(host.execCalls.filter((call) => call.startsWith('du')).length).toBe(1);
    host.now = T0 + 25 * HOUR;
    const third = await collectHostSnapshot(fakeProbes(host), config, cache);
    expect(third.updates?.security).toBe(0);
    expect(third.backup).toMatchObject({ sizeBytes: 3 * GB, growth24hBytes: GB });
  });

  it('falls back to updates-available when apt-check is missing', async () => {
    const host = fakeHost();
    host.files.set(
      '/var/lib/update-notifier/updates-available',
      '3 updates can be applied immediately.\n1 of these updates is a standard security update.\n',
    );
    const snapshot = await collectHostSnapshot(fakeProbes(host), testConfig(), {});
    expect(snapshot.updates).toMatchObject({ source: 'updates-available', total: 3, security: 1 });
  });
});
