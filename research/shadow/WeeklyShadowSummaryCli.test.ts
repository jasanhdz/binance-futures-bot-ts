import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from './WeeklyShadowSummaryCli';

// dotenv is mocked offline (OfflineTestSetup), so the variables come from the process env,
// which loadSecrets merges over the --env-file contents exactly like in production.
const ALERTS = { TELEGRAM_BOT_TOKEN: 'alerts-secret-token', TELEGRAM_CHAT_ID: '-1001' };
const REPORTS = {
  TELEGRAM_REPORTS_BOT_TOKEN: 'reports-secret-token',
  TELEGRAM_REPORTS_CHAT_ID: '-2002',
};

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the CLI offline on an empty data dir and returns the bots that received a message. */
async function runWeekly(env: Record<string, string>): Promise<{ code: number; bots: string[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'weekly-cli-'));
  dirs.push(dir);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const bots: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const token = String(url).match(/bot([^/]+)\/sendMessage/)?.[1];
      const chatId = JSON.parse(String(init?.body)).chat_id;
      bots.push(`${token}@${chatId}`);
      return { ok: true, text: async () => '' };
    }),
  );
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const code = await main([
    '--data-dir',
    path.join(dir, 'data'),
    '--week',
    '2026-W52',
    '--no-research',
    '--telegram',
    '--env-file',
    '/dev/null',
  ]);
  return { code, bots };
}

describe('ops:shadow:weekly --telegram', () => {
  it('sends the weekly summary to the reports bot when TELEGRAM_REPORTS_* are set', async () => {
    const { code, bots } = await runWeekly({ ...ALERTS, ...REPORTS });
    expect(code).toBe(0);
    expect(bots).toEqual(['reports-secret-token@-2002']);
  });

  it('falls back to the alerts bot without TELEGRAM_REPORTS_*', async () => {
    const { code, bots } = await runWeekly(ALERTS);
    expect(code).toBe(0);
    expect(bots).toEqual(['alerts-secret-token@-1001']);
  });

  it('skips the send (exit 0) when no bot is configured', async () => {
    const { code, bots } = await runWeekly({});
    expect(code).toBe(0);
    expect(bots).toEqual([]);
  });
});
