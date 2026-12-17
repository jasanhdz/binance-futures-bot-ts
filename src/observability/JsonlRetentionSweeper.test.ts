import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonlRetentionSweeper } from './JsonlRetentionSweeper';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 17, 12);

describe('JsonlRetentionSweeper', () => {
  let root: string;
  let decisions: string;
  let timing: string;
  let telemetry: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'retention-'));
    await mkdir(join(root, 'decisions'));
    await mkdir(join(root, 'telemetry'));
    decisions = join(root, 'decisions/decisions-v2.jsonl');
    timing = `${decisions}.timing.jsonl`;
    telemetry = join(root, 'telemetry/events-v2.jsonl');
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  async function file(path: string, bytes: number, ageMs: number): Promise<string> {
    await writeFile(path, Buffer.alloc(bytes, 120));
    const at = new Date(NOW - ageMs);
    await utimes(path, at, at);
    return path;
  }
  const rotated = (active: string, stamp: string, seq: number, gz = true) =>
    active.replace(/\.jsonl$/, `.${stamp}.${seq}.jsonl${gz ? '.gz' : ''}`);
  const logger = () => ({ info: vi.fn(), warn: vi.fn() });
  const sweeper = (
    retentionDays: number,
    maxTotalBytes: number,
    log: ReturnType<typeof logger> = logger(),
  ) =>
    new JsonlRetentionSweeper({
      activeFiles: [decisions, timing, telemetry],
      retentionDays,
      maxTotalBytes,
      now: () => NOW,
      logger: log,
    });
  const listDecisions = async () => (await readdir(join(root, 'decisions'))).sort();

  it('deletes rotated files older than the retention and never the active files', async () => {
    await file(decisions, 10, 30 * DAY); // active with an old mtime: must survive
    await file(timing, 10, 30 * DAY);
    const old = await file(rotated(decisions, '2026-11-01T00-00-00-000Z', 1), 10, 20 * DAY);
    const oldTiming = await file(rotated(timing, '2026-11-01T00-00-00-000Z', 1), 10, 20 * DAY);
    const recent = await file(rotated(decisions, '2026-12-16T00-00-00-000Z', 2), 10, DAY);
    const unrelated = await file(join(root, 'decisions/notes.jsonl.gz'), 10, 90 * DAY);
    const log = logger();
    const result = await sweeper(14, 1_000_000, log).sweep();
    expect(result.deleted.map((entry) => [entry.path, entry.reason]).sort()).toEqual(
      [
        [old, 'AGE'],
        [oldTiming, 'AGE'],
      ].sort(),
    );
    expect(await listDecisions()).toEqual(
      [decisions, timing, recent, unrelated].map((path) => basename(path)).sort(),
    );
    expect(log.info).toHaveBeenCalledWith(
      'blackbox_retention_deleted',
      expect.objectContaining({ deletedBytes: 20 }),
    );
  });

  it('deletes the oldest rotated files until the total budget fits', async () => {
    await file(decisions, 100, 0);
    await file(telemetry, 100, 0);
    const a = await file(rotated(decisions, '2026-12-10T00-00-00-000Z', 1), 100, 7 * DAY);
    const b = await file(rotated(telemetry, '2026-12-11T00-00-00-000Z', 1, false), 100, 6 * DAY);
    const c = await file(rotated(decisions, '2026-12-12T00-00-00-000Z', 2), 100, 5 * DAY);
    const result = await sweeper(14, 350).sweep();
    expect(result.totalBytesBefore).toBe(500);
    expect(result.deleted.map((entry) => [entry.path, entry.reason])).toEqual([
      [a, 'BUDGET'],
      [b, 'BUDGET'],
    ]);
    expect(result.totalBytesAfter).toBe(300);
    expect(await listDecisions()).toEqual([basename(decisions), basename(c)].sort());
  });

  it('warns when the active files alone exceed the budget and skips fresh rotations', async () => {
    await file(decisions, 500, 0);
    const fresh = await file(rotated(decisions, '2026-12-17T11-59-00-000Z', 1, false), 10, 1_000);
    const log = logger();
    const result = await sweeper(14, 100, log).sweep();
    expect(result.deleted).toEqual([]);
    expect(await listDecisions()).toContain(basename(fresh));
    expect(log.warn).toHaveBeenCalledWith(
      'blackbox_retention_budget_exceeded',
      expect.objectContaining({ totalBytes: 510 }),
    );
  });

  it('tolerates missing directories and rejects invalid limits', async () => {
    await rm(join(root, 'telemetry'), { recursive: true });
    await expect(sweeper(14, 100).sweep()).resolves.toMatchObject({ deleted: [] });
    expect(() => sweeper(0, 100)).toThrow('JSONL_RETENTION_INVALID_LIMITS');
  });

  it('runs at start and periodically until stopped', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const instance = sweeper(14, 1_000);
      const spy = vi.spyOn(instance, 'sweep');
      instance.start(60_000);
      expect(spy).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(120_000);
      expect(spy).toHaveBeenCalledTimes(3);
      await instance.stop();
      vi.advanceTimersByTime(120_000);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
