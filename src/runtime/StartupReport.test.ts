import { describe, expect, it, vi } from 'vitest';
import { reportStartup, type StartupStatus } from './StartupReport';

const status: StartupStatus = {
  identity: { user: 'u', hostname: 'h', platform: 'linux', release: 'r' },
  account: { walletBalance: 1_000 },
  externalPositions: [],
};

function deps(startupNotice?: boolean) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const notifier = { send: vi.fn(async () => undefined) };
  const formatNotice = vi.fn((s: StartupStatus) => `notice ${s.identity.hostname}`);
  return { logger, notifier, formatNotice, startupNotice };
}

describe('startup report', () => {
  it('sends the single notice to the alerts channel', async () => {
    const d = deps();
    await reportStartup(d, status);
    await vi.waitFor(() => expect(d.notifier.send).toHaveBeenCalledWith('alerts', 'notice h'));
    expect(d.formatNotice).toHaveBeenCalledWith(status);
  });

  it('sends nothing when telegram.notifications.startup is false', async () => {
    const d = deps(false);
    await reportStartup(d, status);
    await new Promise((resolve) => setImmediate(resolve));
    expect(d.notifier.send).not.toHaveBeenCalled();
  });

  it('logs (never throws) when the notice fails to build or send', async () => {
    const d = deps();
    d.formatNotice.mockImplementationOnce(() => {
      throw new Error('bad');
    });
    await expect(reportStartup(d, status)).resolves.toBeUndefined();
    expect(d.logger.warn).toHaveBeenCalledWith(
      'startup_telegram_notification_failed',
      expect.anything(),
    );
    d.notifier.send.mockRejectedValueOnce(new Error('telegram down'));
    await reportStartup(d, status);
    await vi.waitFor(() => expect(d.logger.warn).toHaveBeenCalledTimes(2));
  });
});
