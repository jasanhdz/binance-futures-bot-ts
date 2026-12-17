/**
 * Configuration of the server-health monitor (`config/server-monitor.yaml`).
 *
 * Independent of the bot's `config/*.yaml`: the monitor is a separate process so it still
 * alerts when the bot is down. Every key has a default; paths accept `~` (home) and
 * `${repo}` (the repository the monitor runs from, or `repo_dir`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { z } from 'zod';

const positive = z.number().positive();
const percent = z.number().min(0).max(100);

const jobLogSchema = z.strictObject({
  /** pm2 app name (for messages); the job's own log proves a successful run. */
  name: z.string().min(1),
  path: z.string().min(1),
  /** The last successful run must be newer than this. */
  max_age_h: positive,
});

export const serverMonitorSchema = z.strictObject({
  label: z.string().min(1).default('Berzerker Ubuntu Server'),
  check_interval_s: z.number().int().min(10).default(60),
  repeat_after_min: positive.default(60),
  notify_resolved: z.boolean().default(true),
  state_file: z.string().min(1).default('~/.local/state/berzerker-monitor/state.json'),
  /** Repository used for `${repo}`; default: the checkout the monitor runs from. */
  repo_dir: z.string().min(1).optional(),
  disk: z
    .strictObject({
      paths: z.array(z.string().min(1)).default(['/', '${repo}']),
      max_used_percent: percent.default(90),
      min_free_gb: z.number().min(0).default(20),
      max_inode_used_percent: percent.default(90),
    })
    .prefault({}),
  memory: z
    .strictObject({
      min_available_percent: percent.default(10),
      max_swap_used_percent: percent.default(50),
    })
    .prefault({}),
  load: z
    .strictObject({
      /** Load average divided by the number of CPUs. */
      max_per_cpu_1m: positive.default(2),
      max_per_cpu_5m: positive.default(1),
      /** The condition must hold this long before it is notified. */
      sustained_min: z.number().min(0).default(10),
    })
    .prefault({}),
  temperature: z
    .strictObject({
      enabled: z.boolean().default(true),
      max_celsius: positive.default(85),
    })
    .prefault({}),
  pm2: z
    .strictObject({
      enabled: z.boolean().default(true),
      command: z.string().min(1).default('pm2'),
      /** Daemons that must be `online`. */
      expected_online: z.array(z.string().min(1)).default(['micro-burst-shadow']),
      down_grace_min: z.number().min(0).default(3),
      /** cron_restart jobs that must exist and whose last run must not have failed. */
      scheduled_jobs: z
        .array(z.string().min(1))
        .default(['candidate-monitor', 'bot-backup', 'weekly-shadow-summary']),
      crash_loop_restarts: z.number().int().min(1).default(3),
      crash_loop_window_min: positive.default(60),
      /** One notice each time an expected daemon's restart counter grows. */
      notify_restarts: z.boolean().default(true),
    })
    .prefault({}),
  job_logs: z.array(jobLogSchema).default([
    {
      name: 'bot-backup',
      path: '~/Develop/archive/backups/bot-daily/backup.log',
      max_age_h: 26,
    },
    { name: 'weekly-shadow-summary', path: '${repo}/data/reports/weekly/cron.log', max_age_h: 192 },
    {
      name: 'candidate-monitor',
      path: '${repo}/research/data/cache/reports/monitor/cron.log',
      max_age_h: 792,
    },
  ]),
  /** A run that started and did not finish within this time counts as failed. */
  job_stuck_after_h: positive.default(3),
  updates: z
    .strictObject({
      enabled: z.boolean().default(true),
      check_interval_h: positive.default(24),
      /** Alert when more security updates than this are pending. */
      max_security: z.number().int().min(0).default(0),
      repeat_after_h: positive.default(24),
    })
    .prefault({}),
  ntp: z
    .strictObject({
      enabled: z.boolean().default(true),
      grace_min: z.number().min(0).default(30),
    })
    .prefault({}),
  bot_ready: z
    .strictObject({
      enabled: z.boolean().default(true),
      url: z.string().url().default('http://127.0.0.1:8010/ready'),
      timeout_ms: z.number().int().positive().default(5000),
      not_ready_min: z.number().min(0).default(10),
    })
    .prefault({}),
  backup: z
    .strictObject({
      enabled: z.boolean().default(true),
      root: z.string().min(1).default('~/Develop/archive/backups/bot-daily'),
      size_check_interval_h: positive.default(6),
      max_total_gb: positive.default(100),
      max_growth_gb_per_day: positive.default(10),
    })
    .prefault({}),
  heartbeat: z
    .strictObject({
      enabled: z.boolean().default(true),
      time_utc: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM (UTC)')
        .default('08:05'),
    })
    .prefault({}),
});

export type ServerMonitorConfig = z.infer<typeof serverMonitorSchema>;

export interface PathContext {
  readonly home: string;
  readonly repoDir: string;
}

export function expandPath(value: string, context: PathContext): string {
  const withRepo = value.replaceAll('${repo}', context.repoDir);
  const withHome =
    withRepo === '~' || withRepo.startsWith('~/')
      ? path.join(context.home, withRepo.slice(1))
      : withRepo;
  return path.resolve(withHome);
}

/** Parses and validates a YAML document (empty = all defaults) and expands every path. */
export function parseServerMonitorConfig(
  document: unknown,
  context: PathContext,
): ServerMonitorConfig {
  const parsed = serverMonitorSchema.parse(document ?? {});
  const repoDir = parsed.repo_dir ? expandPath(parsed.repo_dir, context) : context.repoDir;
  const paths = { ...context, repoDir };
  const expand = (value: string) => expandPath(value, paths);
  return {
    ...parsed,
    repo_dir: repoDir,
    state_file: expand(parsed.state_file),
    disk: { ...parsed.disk, paths: parsed.disk.paths.map(expand) },
    job_logs: parsed.job_logs.map((job) => ({ ...job, path: expand(job.path) })),
    backup: { ...parsed.backup, root: expand(parsed.backup.root) },
  };
}

export function loadServerMonitorConfig(
  file: string | undefined,
  context: PathContext = { home: os.homedir(), repoDir: process.cwd() },
): ServerMonitorConfig {
  const document = file ? yaml.load(fs.readFileSync(file, 'utf8')) : {};
  try {
    return parseServerMonitorConfig(document, context);
  } catch (error) {
    if (error instanceof z.ZodError)
      throw new Error(
        `Invalid server-monitor config${file ? ` (${file})` : ''}:\n${z.prettifyError(error)}`,
        { cause: error },
      );
    throw error;
  }
}
