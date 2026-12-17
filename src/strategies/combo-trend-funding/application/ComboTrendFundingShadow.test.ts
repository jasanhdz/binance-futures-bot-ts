import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  PaperDayRecord,
  PaperPortfolioState,
} from '../../portfolio/application/PaperPortfolioStore';
import { comboSeries } from '../domain/ComboTrendFunding';
import { ComboStore, ComboTrendFundingShadow } from './ComboTrendFundingShadow';
import { recordingLogger } from '../../../testing/trendEnsembleFixtures';

const DAY = 86_400_000;
const START = Date.parse('2026-12-18T00:00:00Z');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** In-memory sleeve: day records with a deterministic return pattern. */
class FakeSleeve {
  days: PaperDayRecord[] = [];
  constructor(
    private readonly firstDayMs: number,
    private readonly pattern: (i: number) => number,
  ) {}
  processThrough(dayMs: number): void {
    let equity = this.days.at(-1)?.equity ?? 10_000;
    for (
      let d = (this.days.at(-1)?.dayOpenMs ?? this.firstDayMs - DAY) + DAY;
      d <= dayMs;
      d += DAY
    ) {
      const i = Math.round((d - this.firstDayMs) / DAY);
      const r = i === 0 ? 0 : this.pattern(i);
      equity *= 1 + r;
      this.days.push({
        day: new Date(d).toISOString().slice(0, 10),
        dayOpenMs: d,
        equity,
        dailyReturn: r,
        grossExposure: 1,
        netExposure: 0.1,
        fundingPaid: 2,
        execution: { fees: 1, slippage: 0.5 },
      } as unknown as PaperDayRecord);
    }
  }
  loadState(): PaperPortfolioState | undefined {
    const last = this.days.at(-1);
    return last ? ({ lastProcessedDayMs: last.dayOpenMs } as PaperPortfolioState) : undefined;
  }
  loadDays(): PaperDayRecord[] {
    return [...this.days];
  }
}

function setup(dir?: string, equity = 10_000, notify?: (text: string) => Promise<void>) {
  const root = dir ?? mkdtempSync(path.join(tmpdir(), 'combo-'));
  if (!dir) dirs.push(root);
  const trend = new FakeSleeve(START - 10 * DAY, (i) => ((i * 7) % 5) / 500 - 0.004);
  const funding = new FakeSleeve(START - 3 * DAY, (i) => ((i * 3) % 4) / 800 - 0.0015);
  let nowMs = START;
  const logger = recordingLogger();
  const make = (eq = equity) =>
    new ComboTrendFundingShadow({
      trend,
      funding,
      store: new ComboStore(root),
      paperEquityUsdt: eq,
      expectedDelayMs: 120_000,
      logger,
      now: () => nowMs,
      notify,
    });
  return {
    root,
    trend,
    funding,
    logger,
    make,
    setNow: (ms: number) => {
      nowMs = ms;
    },
  };
}

describe('ComboTrendFundingShadow', () => {
  it('starts at the first paired day on or after 2026-12-18 and follows the domain', async () => {
    const { trend, funding, make, setNow, root } = setup();
    const combo = make();
    trend.processThrough(START - DAY);
    funding.processThrough(START - DAY);
    // Before the first close after the pre-registered start: nothing to do, no retry loop.
    setNow(START + DAY);
    expect(await combo.runDue()).toEqual({ status: 'UP_TO_DATE', processedDays: [] });
    // After it, while the sleeves have not processed 2026-12-18: retried.
    setNow(START + 2 * DAY);
    expect((await combo.runDue()).status).toBe('NOT_READY');
    for (let d = START; d <= START + 40 * DAY; d += DAY) {
      trend.processThrough(d);
      funding.processThrough(d);
      setNow(d + DAY + 300_000);
      expect((await combo.runDue()).status).toBe('PROCESSED');
    }
    const days = new ComboStore(root).loadDays();
    expect(days[0].day).toBe('2026-12-18');
    expect(days).toHaveLength(41);
    const pick = (sleeve: FakeSleeve) =>
      sleeve.days
        .filter((d) => d.dayOpenMs >= START)
        .map((d) => ({ dailyReturn: d.dailyReturn, grossExposure: d.grossExposure }));
    const expected = comboSeries(
      days.map((d) => d.day),
      pick(trend),
      pick(funding),
      10_000,
    );
    days.forEach((record, i) => expect(record.equity).toBe(expected[i].equity));
    expect(days[25].weights!.trend).not.toBe(0.5);
    // Funding and sleeve costs are carried in combo USDT.
    const prev = days[0].sleeves;
    expect(days[1].fundingPaid).toBeCloseTo(
      (0.5 * 2 * 10_000) / prev.trend.equity + (0.5 * 2 * 10_000) / prev.funding.equity,
      9,
    );
    expect(days[1].tradingCosts).toBeGreaterThan(0);
  });

  it('waits for the lagging sleeve, then catches up in order (idempotent)', async () => {
    const { trend, funding, make, setNow, root } = setup();
    const combo = make();
    trend.processThrough(START + 5 * DAY);
    funding.processThrough(START + 2 * DAY);
    setNow(START + 6 * DAY + 300_000);
    expect(await combo.runDue()).toMatchObject({ status: 'PROCESSED' });
    expect(new ComboStore(root).loadState()!.lastProcessedDayMs).toBe(START + 2 * DAY);
    expect((await combo.runDue()).status).toBe('NOT_READY');
    funding.processThrough(START + 5 * DAY);
    // A restart in between reads the persisted book.
    const restarted = make();
    expect((await restarted.runDue()).processedDays).toEqual([
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
    ]);
    expect((await restarted.runDue()).status).toBe('UP_TO_DATE');
    expect(new ComboStore(root).loadDays()).toHaveLength(6);
  });

  it('sends one informational summary per processing run (none when up to date)', async () => {
    const sent: string[] = [];
    const { trend, funding, make, setNow } = setup(undefined, 10_000, async (text) => {
      sent.push(text);
    });
    const combo = make();
    trend.processThrough(START + 2 * DAY);
    funding.processThrough(START + 2 * DAY);
    setNow(START + 3 * DAY + 300_000);
    expect((await combo.runDue()).status).toBe('PROCESSED');
    expect((await combo.runDue()).status).toBe('UP_TO_DATE');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^🧩 Combo H6 \(shadow\) · 2026-12-20 \(\+2 días recuperados\)\n/);
    expect(sent[0]).toMatch(/\nCapital \d{1,2}\.\d{3},\d{2} USDT · día [+-]\d+,\d{2} % · total /);
    expect(sent[0]).toMatch(/\nPesos: tendencia \d+ % · funding \d+ %$/);
  });

  it('a failed summary never affects the book', async () => {
    const { trend, funding, make, setNow, logger, root } = setup(undefined, 10_000, () =>
      Promise.reject(new Error('telegram down')),
    );
    trend.processThrough(START);
    funding.processThrough(START);
    setNow(START + DAY + 300_000);
    expect((await make().runDue()).status).toBe('PROCESSED');
    expect(new ComboStore(root).loadDays()).toHaveLength(1);
    expect(logger.events).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'combo_trend_funding_summary_notify_failed',
      }),
    );
  });

  it('refuses a state written with another paper equity', async () => {
    const { trend, funding, make, setNow, root, logger } = setup();
    trend.processThrough(START + DAY);
    funding.processThrough(START + DAY);
    setNow(START + 2 * DAY + 300_000);
    await make().runDue();
    const other = setup(root, 5_000).make();
    expect((await other.runDue()).status).toBe('DISABLED');
    expect(other.snapshot()).toMatchObject({ disabledReason: 'STATE_INCOMPATIBLE_WITH_CONFIG' });
    expect(logger.events.some((e) => e.message === 'combo_trend_funding_started')).toBe(true);
  });

  it('exposes the fields /ready and the alerts read', async () => {
    const { trend, funding, make, setNow } = setup();
    const combo = make();
    trend.processThrough(START + DAY);
    funding.processThrough(START + DAY);
    setNow(START + 2 * DAY + 300_000);
    await combo.runDue();
    expect(combo.snapshot()).toMatchObject({
      strategy: 'COMBO_TREND_FUNDING',
      mode: 'shadow',
      disabledReason: null,
      lastRun: { status: 'PROCESSED' },
      firstDecisionDay: '2026-12-18',
      lastProcessedDay: '2026-12-19',
    });
  });
});
