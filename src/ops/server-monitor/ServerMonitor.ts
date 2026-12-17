/**
 * Server-health monitor loop ("Berzerker Ubuntu Server").
 *
 * Every `check_interval_s` it collects a HostSnapshot, evaluates the rules and sends to
 * the **alerts** channel only what changed: a new alert (after its grace), a reminder
 * every `repeat_after_min` while it stays active, "resuelto" when it clears, a notice
 * when the server rebooted (boot id changed) and when an expected pm2 daemon restarted.
 * Once a day at `heartbeat.time_utc` it sends a one-line-per-area summary to the
 * **reports** channel. State is persisted after every cycle so a restart does not
 * re-send active alerts. Without Telegram the same events are only logged.
 */
import type { TelegramChannelSender } from '../../notifications/TelegramChannels';
import type { Logger } from '../../observability/Logger';
import {
  duration,
  evaluateConditions,
  summarizeSnapshot,
  type MonitorCondition,
} from './HealthRules';
import type { HostProbes } from './HostProbes';
import { collectHostSnapshot, type HostSnapshot } from './HostSnapshot';
import {
  emptyState,
  reconcileAlerts,
  trackPm2Restarts,
  type AlertEvent,
  type MonitorState,
  type StateStore,
} from './MonitorState';
import type { ServerMonitorConfig } from './ServerMonitorConfig';

const MINUTE_MS = 60_000;

export interface ServerMonitorDeps {
  readonly config: ServerMonitorConfig;
  readonly probes: HostProbes;
  readonly store: StateStore;
  /** Telegram; null = log only. */
  readonly sender: TelegramChannelSender | null;
  readonly logger: Pick<Logger, 'info' | 'warn'>;
  readonly setInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearInterval?: (timer: unknown) => void;
}

export interface CycleResult {
  readonly snapshot: HostSnapshot;
  readonly conditions: readonly MonitorCondition[];
  readonly events: readonly AlertEvent[];
  /** Text sent (or that would be sent) to the alerts channel; null when nothing changed. */
  readonly alertText: string | null;
  /** Heartbeat text when one was due this cycle. */
  readonly heartbeatText: string | null;
}

export class ServerMonitor {
  private readonly state: MonitorState;
  private timer: unknown;
  private running?: Promise<CycleResult | null>;

  constructor(private readonly deps: ServerMonitorDeps) {
    // Without saved state (first run) the boot id is only recorded: no reboot notice.
    this.state = deps.store.load() ?? emptyState();
  }

  start(): void {
    if (this.timer !== undefined) return;
    const schedule = this.deps.setInterval ?? setInterval;
    this.timer = schedule(() => void this.check(), this.deps.config.check_interval_s * 1000);
    void this.check();
  }

  stop(): void {
    if (this.timer === undefined) return;
    (this.deps.clearInterval ?? ((handle) => clearInterval(handle as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  /** One cycle; overlapping calls share the cycle in flight. Never rejects. */
  check(): Promise<CycleResult | null> {
    this.running ??= this.runCycle()
      .catch((error) => {
        this.deps.logger.warn('server_monitor_cycle_failed', { error: String(error) });
        return null;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  /** Waits for the cycle in flight (used on shutdown). */
  async idle(): Promise<void> {
    await this.running;
  }

  async runCycle(): Promise<CycleResult> {
    const { config, logger } = this.deps;
    const state = this.state;
    const snapshot = await collectHostSnapshot(this.deps.probes, config, state.cache);
    const nowMs = snapshot.nowMs;
    const notices: string[] = [];

    if (snapshot.bootId) {
      if (state.bootId && state.bootId !== snapshot.bootId) {
        logger.warn('server_monitor_reboot_detected', { uptimeSec: snapshot.uptimeSec });
        notices.push(
          `🔄 **Servidor reiniciado**\nArrancó ${
            snapshot.uptimeSec === null
              ? 'hace poco'
              : `hace ${duration(snapshot.uptimeSec * 1000)}`
          }. Comprueba que pm2 ha levantado los procesos (\`pm2 status\`).`,
        );
      }
      state.bootId = snapshot.bootId;
    }

    let recentRestarts = new Map<string, number>();
    if (snapshot.pm2?.ok) {
      const observed = trackPm2Restarts(
        state.pm2,
        snapshot.pm2.processes,
        config.pm2.expected_online,
        nowMs,
        config.pm2.crash_loop_window_min * MINUTE_MS,
      );
      recentRestarts = observed.recentRestarts;
      for (const { name, from, to } of observed.restarted) {
        logger.warn('server_monitor_pm2_restart', { name, from, to });
        if (config.pm2.notify_restarts)
          notices.push(
            `♻️ **${name} se reinició**\npm2: reinicios ${from} → ${to}. Revisa \`pm2 logs ${name}\`.`,
          );
      }
    }

    const conditions = evaluateConditions(snapshot, config, { recentRestarts });
    const events = reconcileAlerts(state.alerts, conditions, nowMs, {
      repeatMs: config.repeat_after_min * MINUTE_MS,
      notifyResolved: config.notify_resolved,
    });
    for (const event of events) {
      const context = {
        key: event.entry.key,
        message: event.entry.message,
        activeForMs: event.activeForMs,
      };
      if (event.kind === 'resolved') logger.info('server_monitor_alert_resolved', context);
      else if (event.kind === 'raised') logger.warn('server_monitor_alert_raised', context);
      else logger.warn('server_monitor_alert_still_active', context);
    }

    const alertText = formatAlertMessage(config.label, notices, events);
    const heartbeatDay = this.heartbeatDue(nowMs);
    const heartbeatText = heartbeatDay
      ? formatHeartbeat(config.label, snapshot, config, this.raisedKeys())
      : null;

    if (alertText) await this.deliver('alerts', alertText);
    if (heartbeatText && heartbeatDay) {
      if (await this.deliver('reports', heartbeatText)) state.lastHeartbeatDay = heartbeatDay;
      logger.info('server_monitor_heartbeat', { day: heartbeatDay });
    }
    this.persist();
    return { snapshot, conditions, events, alertText, heartbeatText };
  }

  private raisedKeys(): string[] {
    return Object.values(this.state.alerts)
      .filter((entry) => entry.raisedAtMs !== undefined)
      .map((entry) => entry.key);
  }

  /** The UTC day whose heartbeat is due now, or null. */
  private heartbeatDue(nowMs: number): string | null {
    const heartbeat = this.deps.config.heartbeat;
    if (!heartbeat.enabled) return null;
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (this.state.lastHeartbeatDay === day) return null;
    const [hours, minutes] = heartbeat.time_utc.split(':').map(Number);
    const dueAtMs = Date.parse(`${day}T00:00:00Z`) + (hours * 60 + minutes) * MINUTE_MS;
    return nowMs >= dueAtMs ? day : null;
  }

  /** True when delivered (or when Telegram is not configured and it was only logged). */
  private async deliver(channel: 'alerts' | 'reports', text: string): Promise<boolean> {
    if (!this.deps.sender) {
      this.deps.logger.info('server_monitor_message_not_sent', { channel, text });
      return true;
    }
    try {
      await this.deps.sender.send(channel, text);
      return true;
    } catch (error) {
      this.deps.logger.warn('server_monitor_send_failed', { channel, error: String(error) });
      return false;
    }
  }

  private persist(): void {
    try {
      this.deps.store.save(this.state);
    } catch (error) {
      this.deps.logger.warn('server_monitor_state_save_failed', { error: String(error) });
    }
  }
}

export function formatAlertMessage(
  label: string,
  notices: readonly string[],
  events: readonly AlertEvent[],
): string | null {
  const parts = [...notices];
  for (const { kind, entry, activeForMs } of events) {
    if (kind === 'raised') parts.push(`🚨 **${entry.title}**\n${entry.message}`);
    else if (kind === 'repeat')
      parts.push(
        `⏳ **Sigue activo desde hace ${duration(activeForMs)}: ${entry.title}**\n${entry.message}`,
      );
    else parts.push(`✅ **Resuelto tras ${duration(activeForMs)}:** ${entry.title}`);
  }
  return parts.length ? `🖥️ **${label}**\n\n${parts.join('\n\n')}` : null;
}

export function formatHeartbeat(
  label: string,
  snapshot: HostSnapshot,
  config: ServerMonitorConfig,
  activeKeys: readonly string[],
): string {
  const lines = summarizeSnapshot(snapshot, config, activeKeys);
  return `🖥️ **${label}**: informe diario\n\n${lines.join('\n')}`;
}
