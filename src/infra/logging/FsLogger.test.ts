import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FsLogger, resetFsLoggerTelegramDedupeForTests } from './FsLogger';
import * as fs from 'fs';

vi.mock('fs', async (importOriginal) => {
  const mocked = {
    ...(await importOriginal<typeof import('fs')>()),
    readdirSync: vi.fn(() => []),
    appendFile: vi.fn((_file, _line, callback) => callback(null)),
  };
  return { ...mocked, default: mocked };
});

const systemErrorSink = vi.fn(async (_text: string) => undefined);

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('FsLogger Telegram system error dedupe', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFsLoggerTelegramDedupeForTests();
  });

  it('dedupes identical Telegram SYSTEM ERROR messages while still logging locally', async () => {
    const logger = new FsLogger({ systemErrorSink });

    logger.error('entry evaluation error', { error: 'TypeError: fetch failed' });
    logger.error('entry evaluation error', { error: 'TypeError: fetch failed' });
    await flushAsync();

    expect(systemErrorSink).toHaveBeenCalledTimes(1);
    expect(fs.appendFile).toHaveBeenCalledTimes(2);
  });

  it('does not dedupe different error causes', async () => {
    const logger = new FsLogger({ systemErrorSink });

    logger.error('entry evaluation error', { error: 'TypeError: fetch failed' });
    logger.error('entry evaluation error', { error: 'AxiosError: timeout of 5000ms exceeded' });
    await flushAsync();

    expect(systemErrorSink).toHaveBeenCalledTimes(2);
  });

  it('never forwards errors when no sink is configured (telegram disabled)', async () => {
    const logger = new FsLogger();
    logger.error('entry evaluation error', { error: 'boom' });
    await flushAsync();
    expect(systemErrorSink).not.toHaveBeenCalled();
  });
});
