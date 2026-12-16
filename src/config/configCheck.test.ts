import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runConfigCheck } from './configCheck';
import { REPO_ROOT } from './secrets';

const testnetLive = path.join(REPO_ROOT, 'config/bot.testnet-live.yaml');

describe('config:check', () => {
  it('validates the testnet live config offline and warns about missing keys', () => {
    const text = runConfigCheck(['--env-file', '/dev/null', '--config', testnetLive]);
    expect(text).toMatch(/no Binance testnet API key\/secret is set .* will refuse to start/);
    expect(text).not.toMatch(/FAULT INJECTION/);
    expect(text.trimEnd().endsWith('# OK')).toBe(true);
  });

  it('checks every committed config file', () => {
    for (const name of ['bot.yaml', 'bot.mainnet.yaml', 'bot.testnet-live.yaml'])
      expect(
        runConfigCheck([
          '--env-file',
          '/dev/null',
          '--config',
          path.join(REPO_ROOT, 'config', name),
        ]).trimEnd(),
      ).toMatch(/# OK$/);
  });
});
