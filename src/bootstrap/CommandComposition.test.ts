import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadPortfolio } from './CommandComposition';
import { telegramCommandsSummary } from './StartupCheck';
import { parseBotConfig } from '../config/loadConfig';
import type { Secrets } from '../config/secrets';

describe('CommandComposition', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads a paper store read-only; no store yet = a short reason', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-data-'));
    dirs.push(dataDir);
    expect(loadPortfolio('funding', dataDir)).toEqual({
      kind: 'funding',
      unavailable: 'Sin datos todavía (aún no ha procesado su primer día).',
    });
    const dir = path.join(dataDir, 'trend-ensemble');
    fs.mkdirSync(dir);
    const day = Date.parse('2026-12-10T00:00:00Z');
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify({
        version: 1,
        paperEquityUsdt: 10_000,
        firstDecisionDayMs: day,
        lastProcessedDayMs: day,
        lastEquity: 10_000,
        peakEquity: 10_000,
        totals: { fees: 0, slippage: 0, funding: 0, tradedNotional: 0, fills: 0 },
      }),
    );
    const before = fs.readdirSync(dir);
    const result = loadPortfolio('trend', dataDir);
    expect(result).toMatchObject({ kind: 'trend', view: { equity: 10_000, days: 0 } });
    expect(fs.readdirSync(dir)).toEqual(before);
    fs.writeFileSync(path.join(dir, 'state.json'), '{broken');
    expect(loadPortfolio('trend', dataDir)).toMatchObject({
      unavailable: expect.stringContaining('Estado ilegible'),
    });
  });

  it('--check summarises the command gating', () => {
    const secrets = (ids: string[]) =>
      ({ telegram: { allowedUserIds: ids } }) as unknown as Secrets;
    const config = (telegram: Record<string, unknown>) =>
      parseBotConfig({ universe: { symbols: ['BTCUSDT'] }, telegram });
    expect(telegramCommandsSummary({ config: config({}), secrets: secrets([]) })).toBe(
      'Telegram commands: off',
    );
    expect(
      telegramCommandsSummary({
        config: config({ commands_enabled: true }),
        secrets: secrets(['1']),
      }),
    ).toBe('Telegram commands: queries on (1 allowed user id(s)), actions (/reset_risk) off');
    expect(
      telegramCommandsSummary({ config: config({ commands_enabled: true }), secrets: secrets([]) }),
    ).toContain('WARNING: none');
  });
});
