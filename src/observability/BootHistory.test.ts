import { describe, expect, it, vi } from 'vitest';
import { BootHistory, type BootHistoryFs } from './BootHistory';

function memoryFs(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const io: BootHistoryFs = {
    readFileSync: (file) => {
      const value = files.get(file);
      if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return value;
    },
    writeFileSync: (file, data) => void files.set(file, data),
    renameSync: (from, to) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    mkdirSync: () => undefined,
  };
  return { files, io };
}

const MINUTE = 60_000;

describe('BootHistory', () => {
  it('persists boots across restarts and counts those inside the window', () => {
    const { files, io } = memoryFs();
    const logger = { warn: vi.fn() };
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 4; i++)
      BootHistory.inDataDir('/data', logger, io).record(t0 + i * MINUTE, 24 * 60 * MINUTE);

    const history = BootHistory.inDataDir('/data', logger, io);
    const boots = history.record(t0 + 40 * MINUTE, 24 * 60 * MINUTE);

    expect(boots).toHaveLength(5);
    expect(history.bootsWithin(t0 + 40 * MINUTE, 30 * MINUTE)).toBe(1);
    expect(history.bootsWithin(t0 + 40 * MINUTE, 60 * MINUTE)).toBe(5);
    expect(JSON.parse(files.get('/data/boot-history.json')!).boots).toHaveLength(5);
    expect(files.has('/data/boot-history.json.tmp')).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('drops boots older than the retention window', () => {
    const { files, io } = memoryFs({
      '/data/boot-history.json': JSON.stringify({ boots: [1, 2, 9_000, 'x'] }),
    });
    const boots = new BootHistory('/data/boot-history.json', { warn: vi.fn() }, io).record(
      10_000,
      5_000,
    );
    expect(boots).toEqual([9_000, 10_000]);
    expect(JSON.parse(files.get('/data/boot-history.json')!)).toEqual({ boots: [9_000, 10_000] });
  });

  it('never blocks startup on an unreadable or unwritable file', () => {
    const { io } = memoryFs({ '/data/boot-history.json': '{not json' });
    const logger = { warn: vi.fn() };
    const failingIo: BootHistoryFs = {
      ...io,
      writeFileSync: () => {
        throw Object.assign(new Error('read-only'), { code: 'EROFS' });
      },
    };
    const history = new BootHistory('/data/boot-history.json', logger, failingIo);
    expect(history.record(500, 1_000)).toEqual([500]);
    expect(history.bootsWithin(500, 1_000)).toBe(1);
    expect(logger.warn.mock.calls.map(([message]) => message)).toEqual([
      'boot_history_unreadable',
      'boot_history_write_failed',
    ]);
  });
});
