import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readServerMonitorStatus, resolveServerMonitorStateFile } from './ServerMonitorStatus';

describe('ServerMonitorStatus', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-state-'));
    dirs.push(dir);
    return dir;
  };

  it('expands ~ and treats an empty value as disabled', () => {
    expect(resolveServerMonitorStateFile('~/.local/state/x.json', '/home/u')).toBe(
      '/home/u/.local/state/x.json',
    );
    expect(resolveServerMonitorStateFile('  ', '/home/u')).toBeUndefined();
    expect(readServerMonitorStatus(undefined)).toEqual({ status: 'disabled' });
  });

  it('reports a missing and an unreadable file', () => {
    const dir = tmp();
    expect(readServerMonitorStatus(path.join(dir, 'none.json'))).toEqual({ status: 'missing' });
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{oops');
    expect(readServerMonitorStatus(bad)).toEqual({ status: 'unreadable' });
  });

  it('lists only raised alerts, since their first sighting', () => {
    const file = path.join(tmp(), 'state.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        alerts: {
          'DISK:/': {
            key: 'DISK:/',
            title: 'Disco casi lleno',
            message: '/ al 91 %',
            firstSeenMs: 1_000,
            raisedAtMs: 2_000,
          },
          LOAD: { key: 'LOAD', title: 'Carga alta', message: 'x', firstSeenMs: 3_000 },
        },
        pm2: {},
        cache: {},
      }),
    );
    const status = readServerMonitorStatus(file);
    expect(status).toMatchObject({
      status: 'ok',
      alerts: [{ key: 'DISK:/', title: 'Disco casi lleno', message: '/ al 91 %', sinceMs: 1_000 }],
    });
    expect(status.status === 'ok' && status.updatedAtMs).toBeGreaterThan(0);
  });
});
