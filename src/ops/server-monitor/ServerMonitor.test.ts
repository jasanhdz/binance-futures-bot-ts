import { describe, expect, it, vi } from 'vitest';
import {
  GB,
  HOUR,
  MINUTE,
  T0,
  fakeHost,
  fakeProbes,
  pm2Entry,
  testConfig,
} from './FakeHostProbes.test-support';
import { MemoryStateStore } from './MonitorState';
import { ServerMonitor } from './ServerMonitor';

function setup(
  options: { config?: Record<string, unknown>; store?: MemoryStateStore; noSender?: boolean } = {},
) {
  const host = fakeHost();
  const store = options.store ?? new MemoryStateStore();
  const sent: { channel: string; text: string }[] = [];
  const sender = {
    send: vi.fn(async (channel: 'alerts' | 'reports', text: string) => {
      sent.push({ channel, text });
    }),
  };
  const logger = { info: vi.fn(), warn: vi.fn() };
  const make = () =>
    new ServerMonitor({
      // Heartbeat off unless a test turns it on.
      config: testConfig({ heartbeat: { enabled: false }, ...options.config }),
      probes: fakeProbes(host),
      store,
      sender: options.noSender ? null : sender,
      logger,
    });
  return { host, store, sent, sender, logger, make };
}

const alerts = (sent: { channel: string; text: string }[]) =>
  sent.filter((message) => message.channel === 'alerts').map((message) => message.text);

describe('ServerMonitor', () => {
  it('sends nothing while healthy', async () => {
    const { make, sent } = setup();
    const monitor = make();
    await monitor.runCycle();
    await monitor.runCycle();
    expect(sent).toEqual([]);
  });

  it('raises once, re-notifies hourly and sends "resuelto" (deduplicated)', async () => {
    const { host, make, sent, logger } = setup();
    const monitor = make();
    host.du = 150 * GB;
    await monitor.runCycle();
    expect(alerts(sent)).toEqual([
      '🖥️ **Berzerker Ubuntu Server**\n\n🚨 **Backups ocupan demasiado**\n/home/u/backups ocupa 150.0 GB (máx. 100 GB).',
    ]);
    host.now += MINUTE;
    await monitor.runCycle();
    host.now += 30 * MINUTE;
    await monitor.runCycle();
    expect(alerts(sent)).toHaveLength(1);
    host.now = T0 + HOUR;
    await monitor.runCycle();
    expect(alerts(sent)[1]).toContain(
      '⏳ **Sigue activo desde hace 60 min: Backups ocupan demasiado**',
    );
    // du is cached for size_check_interval_h (6 h): the size drops at the next measurement.
    host.du = GB;
    host.now = T0 + 7 * HOUR;
    await monitor.runCycle();
    expect(alerts(sent)[alerts(sent).length - 1]).toBe(
      '🖥️ **Berzerker Ubuntu Server**\n\n✅ **Resuelto tras 7.0 h:** Backups ocupan demasiado',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'server_monitor_alert_raised',
      expect.objectContaining({ key: 'BACKUP_SIZE_HIGH' }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      'server_monitor_alert_resolved',
      expect.objectContaining({ key: 'BACKUP_SIZE_HIGH' }),
    );
  });

  it('notifies a pm2 daemon only after its grace', async () => {
    const { host, make, sent } = setup();
    const monitor = make();
    host.pm2 = [pm2Entry('micro-burst-shadow', 'stopped', 2)];
    host.pm2.push(
      pm2Entry('candidate-monitor', 'stopped'),
      pm2Entry('bot-backup', 'stopped'),
      pm2Entry('weekly-shadow-summary', 'stopped'),
    );
    await monitor.runCycle();
    host.now += 2 * MINUTE;
    await monitor.runCycle();
    expect(sent).toEqual([]);
    host.now += MINUTE;
    await monitor.runCycle();
    expect(alerts(sent)[0]).toContain('🚨 **Proceso micro-burst-shadow caído**');
  });

  it('announces a reboot when the boot id changes, but not on the very first run', async () => {
    const { host, make, sent, store } = setup();
    await make().runCycle();
    expect(sent).toEqual([]);
    host.files.set('/proc/sys/kernel/random/boot_id', 'boot-2\n');
    host.files.set('/proc/uptime', '240.0 100.0\n');
    host.now += 10 * MINUTE;
    const restarted = make(); // the monitor itself comes back after the reboot
    await restarted.runCycle();
    expect(alerts(sent)).toEqual([
      '🖥️ **Berzerker Ubuntu Server**\n\n🔄 **Servidor reiniciado**\nArrancó hace 4 min. Comprueba que pm2 ha levantado los procesos (`pm2 status`).',
    ]);
    expect(store.state?.bootId).toBe('boot-2');
    await restarted.runCycle();
    expect(alerts(sent)).toHaveLength(1);
  });

  it('notices each restart of an expected daemon and raises a crash loop', async () => {
    const { host, make, sent } = setup();
    const monitor = make();
    await monitor.runCycle();
    const restarts = (count: number) => {
      host.pm2 = [
        pm2Entry('micro-burst-shadow', 'online', count),
        pm2Entry('candidate-monitor', 'stopped'),
        pm2Entry('bot-backup', 'stopped'),
        pm2Entry('weekly-shadow-summary', 'stopped'),
      ];
    };
    restarts(3);
    host.now += MINUTE;
    await monitor.runCycle();
    expect(alerts(sent)[0]).toContain(
      '♻️ **micro-burst-shadow se reinició**\npm2: reinicios 2 → 3.',
    );
    restarts(5);
    host.now += MINUTE;
    await monitor.runCycle();
    expect(alerts(sent)[1]).toContain('🚨 **micro-burst-shadow se reinicia en bucle**');
  });

  it('persists active alerts so a restarted monitor does not re-send them', async () => {
    const { host, make, sent } = setup();
    host.ntp = 'no';
    host.now = T0;
    const first = make();
    await first.runCycle();
    host.now += 31 * MINUTE;
    await first.runCycle();
    expect(alerts(sent)).toHaveLength(1);
    const second = make();
    host.now += MINUTE;
    await second.runCycle();
    expect(alerts(sent)).toHaveLength(1);
    host.ntp = 'yes';
    host.now += MINUTE;
    await second.runCycle();
    expect(alerts(sent)[1]).toContain('✅ **Resuelto tras 33 min:** Reloj sin sincronizar');
  });

  it('sends the daily heartbeat to the reports channel once per UTC day', async () => {
    const { host, make, sent } = setup({
      config: { heartbeat: { enabled: true, time_utc: '08:05' } },
    });
    host.now = Date.parse('2026-12-17T08:00:00Z');
    const monitor = make();
    await monitor.runCycle();
    expect(sent).toEqual([]);
    host.now = Date.parse('2026-12-17T08:05:00Z');
    await monitor.runCycle();
    host.now = Date.parse('2026-12-17T20:00:00Z');
    await monitor.runCycle();
    expect(sent.map((message) => message.channel)).toEqual(['reports']);
    expect(sent[0].text.split('\n').slice(0, 3)).toEqual([
      '🖥️ **Berzerker Ubuntu Server**: informe diario',
      '',
      '💾 Disco: / (= /repo) 50 % usado, 500.0 GB libres, inodos 10 %',
    ]);
    host.now = Date.parse('2026-12-18T08:06:00Z');
    await make().runCycle();
    expect(sent.filter((message) => message.channel === 'reports')).toHaveLength(2);
  });

  it('retries the heartbeat next cycle when delivery fails, and logs a failed alert send', async () => {
    const { host, make, sender, logger } = setup({
      config: { heartbeat: { enabled: true, time_utc: '00:00' } },
    });
    sender.send.mockRejectedValueOnce(new Error('Telegram HTTP 502'));
    const monitor = make();
    await monitor.runCycle();
    expect(logger.warn).toHaveBeenCalledWith('server_monitor_send_failed', {
      channel: 'reports',
      error: 'Error: Telegram HTTP 502',
    });
    host.now += MINUTE;
    await monitor.runCycle();
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it('only logs when Telegram is not configured', async () => {
    const { host, make, logger } = setup({ noSender: true });
    host.ready = { error: 'connect ECONNREFUSED' };
    const monitor = make();
    await monitor.runCycle();
    host.now += 10 * MINUTE;
    const result = await monitor.runCycle();
    expect(result.alertText).toContain('🚨 **Bot no está listo**');
    expect(logger.info).toHaveBeenCalledWith(
      'server_monitor_message_not_sent',
      expect.objectContaining({ channel: 'alerts' }),
    );
  });

  it('check() never rejects and start/stop use the injected timer', async () => {
    const { logger } = setup();
    const timers: (() => void)[] = [];
    const clearInterval = vi.fn();
    const monitor = new ServerMonitor({
      config: testConfig({ heartbeat: { enabled: false } }),
      probes: {
        ...fakeProbes(fakeHost()),
        readText: async () => {
          throw new Error('boom');
        },
      },
      store: new MemoryStateStore(),
      sender: null,
      logger,
      setInterval: (fn) => {
        timers.push(fn);
        return 'timer';
      },
      clearInterval,
    });
    monitor.start();
    await monitor.idle();
    expect(timers).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith('server_monitor_cycle_failed', {
      error: 'Error: boom',
    });
    monitor.stop();
    expect(clearInterval).toHaveBeenCalledWith('timer');
  });
});
