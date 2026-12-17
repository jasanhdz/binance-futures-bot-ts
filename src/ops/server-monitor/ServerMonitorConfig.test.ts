import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  expandPath,
  loadServerMonitorConfig,
  parseServerMonitorConfig,
} from './ServerMonitorConfig';

const context = { home: '/home/u', repoDir: '/repo' };

describe('server-monitor config', () => {
  it('fills every default and expands ~ and ${repo}', () => {
    const config = parseServerMonitorConfig(undefined, context);
    expect(config.check_interval_s).toBe(60);
    expect(config.state_file).toBe('/home/u/.local/state/berzerker-monitor/state.json');
    expect(config.disk.paths).toEqual(['/', '/repo']);
    expect(config.pm2.expected_online).toEqual(['micro-burst-shadow']);
    expect(config.pm2.scheduled_jobs).toEqual([
      'candidate-monitor',
      'bot-backup',
      'weekly-shadow-summary',
    ]);
    expect(config.job_logs.map((job) => job.path)).toEqual([
      '/home/u/Develop/archive/backups/bot-daily/backup.log',
      '/repo/data/reports/weekly/cron.log',
      '/repo/research/data/cache/reports/monitor/cron.log',
    ]);
    expect(config.backup.root).toBe('/home/u/Develop/archive/backups/bot-daily');
    expect(config.heartbeat).toEqual({ enabled: true, time_utc: '08:05' });
  });

  it('repo_dir overrides ${repo}', () => {
    const config = parseServerMonitorConfig({ repo_dir: '~/bot' }, context);
    expect(config.repo_dir).toBe('/home/u/bot');
    expect(config.disk.paths).toEqual(['/', '/home/u/bot']);
  });

  it('rejects unknown keys and bad values', () => {
    expect(() => parseServerMonitorConfig({ disk: { max_used: 90 } }, context)).toThrow();
    expect(() => parseServerMonitorConfig({ heartbeat: { time_utc: '8:05' } }, context)).toThrow();
    expect(() => parseServerMonitorConfig({ check_interval_s: 1 }, context)).toThrow();
  });

  it('expandPath leaves absolute paths alone', () => {
    expect(expandPath('/var/log', context)).toBe('/var/log');
    expect(expandPath('~', context)).toBe('/home/u');
  });

  it('the committed config/server-monitor.yaml equals the defaults', () => {
    const file = path.resolve(__dirname, '../../../config/server-monitor.yaml');
    expect(loadServerMonitorConfig(file, context)).toEqual(
      parseServerMonitorConfig(undefined, context),
    );
  });
});
