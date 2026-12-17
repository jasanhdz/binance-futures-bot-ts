import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOUR, MINUTE, T0 } from './FakeHostProbes.test-support';
import type { MonitorCondition } from './HealthRules';
import {
  FileStateStore,
  emptyState,
  reconcileAlerts,
  trackPm2Restarts,
  type AlertEntry,
} from './MonitorState';

const options = { repeatMs: HOUR, notifyResolved: true };
const disk: MonitorCondition = { key: 'DISK_USED:/', title: 'Disco / casi lleno', message: '95 %' };
const load: MonitorCondition = {
  key: 'LOAD_HIGH',
  title: 'Carga alta sostenida',
  message: 'x',
  graceMs: 10 * MINUTE,
};

describe('reconcileAlerts', () => {
  it('raises once, repeats every repeatMs and resolves', () => {
    const alerts: Record<string, AlertEntry> = {};
    expect(reconcileAlerts(alerts, [disk], T0, options).map((e) => e.kind)).toEqual(['raised']);
    expect(reconcileAlerts(alerts, [disk], T0 + MINUTE, options)).toEqual([]);
    expect(reconcileAlerts(alerts, [disk], T0 + 59 * MINUTE, options)).toEqual([]);
    const repeat = reconcileAlerts(alerts, [{ ...disk, message: '96 %' }], T0 + HOUR, options);
    expect(repeat.map((e) => [e.kind, e.entry.message, e.activeForMs])).toEqual([
      ['repeat', '96 %', HOUR],
    ]);
    expect(reconcileAlerts(alerts, [disk], T0 + HOUR + MINUTE, options)).toEqual([]);
    const resolved = reconcileAlerts(alerts, [], T0 + 2 * HOUR, options);
    expect(resolved.map((e) => [e.kind, e.entry.key, e.activeForMs])).toEqual([
      ['resolved', 'DISK_USED:/', 2 * HOUR],
    ]);
    expect(alerts).toEqual({});
  });

  it('waits for the grace and drops a condition that clears inside it silently', () => {
    const alerts: Record<string, AlertEntry> = {};
    expect(reconcileAlerts(alerts, [load], T0, options)).toEqual([]);
    expect(reconcileAlerts(alerts, [load], T0 + 5 * MINUTE, options)).toEqual([]);
    expect(reconcileAlerts(alerts, [], T0 + 6 * MINUTE, options)).toEqual([]);
    expect(reconcileAlerts(alerts, [load], T0 + 7 * MINUTE, options)).toEqual([]);
    const raised = reconcileAlerts(alerts, [load], T0 + 17 * MINUTE, options);
    expect(raised.map((e) => e.kind)).toEqual(['raised']);
  });

  it('honours a per-condition repeat interval and notify_resolved=false', () => {
    const alerts: Record<string, AlertEntry> = {};
    const daily = { ...disk, repeatMs: 24 * HOUR };
    reconcileAlerts(alerts, [daily], T0, options);
    expect(reconcileAlerts(alerts, [daily], T0 + 2 * HOUR, options)).toEqual([]);
    expect(reconcileAlerts(alerts, [daily], T0 + 24 * HOUR, options)).toHaveLength(1);
    expect(
      reconcileAlerts(alerts, [], T0 + 25 * HOUR, { ...options, notifyResolved: false }),
    ).toEqual([]);
  });
});

describe('trackPm2Restarts', () => {
  const proc = (restarts: number) => ({ name: 'bot', status: 'online', restarts });

  it('sets a baseline, counts increments inside the window and resets on a lower counter', () => {
    const tracks = {};
    const watched = ['bot'];
    const window = HOUR;
    expect(trackPm2Restarts(tracks, [proc(2)], watched, T0, window)).toEqual({
      recentRestarts: new Map(),
      restarted: [],
    });
    const first = trackPm2Restarts(tracks, [proc(3)], watched, T0 + MINUTE, window);
    expect(first.restarted).toEqual([{ name: 'bot', from: 2, to: 3 }]);
    expect(first.recentRestarts.get('bot')).toBe(1);
    const jump = trackPm2Restarts(tracks, [proc(5)], watched, T0 + 2 * MINUTE, window);
    expect(jump.recentRestarts.get('bot')).toBe(3);
    const later = trackPm2Restarts(tracks, [proc(5)], watched, T0 + 2 * HOUR, window);
    expect(later.recentRestarts.size).toBe(0);
    const reset = trackPm2Restarts(tracks, [proc(0)], watched, T0 + 3 * HOUR, window);
    expect(reset.restarted).toEqual([]);
    expect(trackPm2Restarts(tracks, [proc(1)], watched, T0 + 4 * HOUR, window).restarted).toEqual([
      { name: 'bot', from: 0, to: 1 },
    ]);
  });
});

describe('FileStateStore', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips the state atomically and treats a corrupt file as no state', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-monitor-'));
    const file = path.join(dir, 'nested', 'state.json');
    const onCorrupt = vi.fn();
    const store = new FileStateStore(file, onCorrupt);
    expect(store.load()).toBeNull();
    const state = { ...emptyState(), bootId: 'b1', lastHeartbeatDay: '2026-12-17' };
    store.save(state);
    expect(store.load()).toEqual(state);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['state.json']);
    fs.writeFileSync(file, '{not json');
    expect(store.load()).toBeNull();
    expect(onCorrupt).toHaveBeenCalledOnce();
  });
});
