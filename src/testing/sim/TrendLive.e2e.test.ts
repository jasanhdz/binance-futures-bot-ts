/**
 * End-to-end tests of the trend-ensemble LIVE executor against the in-memory Binance
 * simulator: real planner, real journal files, real risk arithmetic; only the venue is fake.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TrendLiveSettings } from '../../config/views';
import { TREND_LIVE_MAINNET_REFUSAL } from '../../config/schema';
import { TrendLiveExecutor } from '../../strategies/trend-ensemble/application/TrendLiveExecutor';
import {
  TrendLiveStore,
  pendingIntents,
  type TrendOrderIntent,
} from '../../strategies/trend-ensemble/application/TrendLiveStore';
import type { TrendDayRecord } from '../../strategies/trend-ensemble/application/TrendPaperStore';
import { recordingLogger } from '../trendEnsembleFixtures';
import { FakeBinanceExchange } from './FakeBinanceExchange';

const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'DOGEUSDT'];
const DAY = 86_400_000;
const D1 = Date.parse('2026-12-16T00:00:00Z');

const SETTINGS: TrendLiveSettings = {
  capitalUsdt: 10_000,
  orderType: 'market',
  limitIocMaxBps: 10,
  maxOrderNotionalUsdt: 2_000,
  sliceIntervalMs: 1_000,
  leverage: 2,
  maxSymbolWeight: 1,
  emergencyStopVolMultiple: 4,
  minLiquidationDistancePct: 0.2,
  maxRebalancePasses: 3,
  unknownOrderGraceMs: 60_000,
  monitorIntervalMs: 300_000,
  maxDrawdownPct: 0.25,
  dailyLossStopPct: 0.05,
  testRebalanceEveryMs: 0,
  testFlipTargetsEveryCycle: false,
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function paperDay(
  dayOpenMs: number,
  weights: Record<string, number>,
  prices: Record<string, number> = { BTCUSDT: 50_000, ETHUSDT: 2_000, DOGEUSDT: 0.4 },
  equity = 10_000,
): TrendDayRecord {
  return {
    day: new Date(dayOpenMs).toISOString().slice(0, 10),
    dayOpenMs,
    equity,
    targets: { signals: {}, weights, grossExposure: 0 },
    execution: { prices, equityAtOpen: equity },
    positionsAfter: Object.fromEntries(
      Object.entries(weights).map(([s, w]) => [s, (w * equity) / prices[s]]),
    ),
  } as unknown as TrendDayRecord;
}

function harness(
  options: {
    wallet?: number;
    settings?: Partial<TrendLiveSettings>;
    environment?: 'testnet' | 'mainnet';
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trend-live-e2e-'));
  dirs.push(dir);
  const clock = { t: D1 + DAY + 120_000 };
  const exchange = new FakeBinanceExchange({
    now: () => clock.t,
    walletUsdt: options.wallet ?? 20_000,
    symbols: {
      BTCUSDT: { price: 50_000, filters: { minNotional: 100 } },
      ETHUSDT: { price: 2_000, filters: { minNotional: 20 } },
      DOGEUSDT: {
        price: 0.4,
        filters: { stepSize: 1, qtyPrecision: 0, tickSize: 0.00001, pricePrecision: 5 },
      },
    },
  });
  const state = { paper: undefined as TrendDayRecord | undefined };
  const logger = recordingLogger();
  const notes: string[] = [];
  const alerts: string[] = [];
  const make = () =>
    new TrendLiveExecutor({
      port: exchange,
      store: new TrendLiveStore(dir),
      latestPaperDay: () => state.paper,
      symbols: SYMBOLS,
      environment: options.environment ?? 'testnet',
      settings: { ...SETTINGS, ...options.settings },
      rebalanceBand: 0.25,
      maxGrossLeverage: 2,
      dailyVol: () => 0.03,
      logger,
      notify: async (text) => void notes.push(text),
      alert: async (text) => void alerts.push(text),
      now: () => clock.t,
      sleep: async (ms) => {
        clock.t += ms;
      },
      lookupDelayMs: 0,
    });
  const qty = (symbol: string) => exchange.positionAmt(symbol);
  const events = (name: string) => logger.events.filter((e) => e.message === name);
  return {
    dir,
    clock,
    exchange,
    state,
    logger,
    notes,
    alerts,
    make,
    qty,
    events,
    store: new TrendLiveStore(dir),
  };
}

const TARGETS = { BTCUSDT: 0.5, ETHUSDT: -0.3, DOGEUSDT: 0.2 };

describe('trend live executor (simulator)', () => {
  it('goes from flat to the targets: isolated 2x, sliced orders, emergency stops, tracking; idempotent', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, TARGETS);
    const live = h.make();
    const result = await live.runCycle();
    expect(result).toMatchObject({ status: 'PROCESSED', cycle: '20261216' });
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.1, 9);
    expect(h.qty('ETHUSDT')).toBeCloseTo(-1.5, 9);
    expect(h.qty('DOGEUSDT')).toBe(5_000);
    for (const s of SYMBOLS) {
      expect(h.exchange.marginTypeOf(s)).toBe('isolated');
      expect(h.exchange.leverageOf(s)).toBe(2);
      const stops = h.exchange.workingStops(s);
      expect(stops).toHaveLength(1);
      expect(stops[0].clientAlgoId).toMatch(/^te-sl-20261216-/);
    }
    // 5000 USDT of BTC with a 2000 cap → 3 slices; ids are deterministic per cycle/symbol.
    const btcOrders = [...h.exchange.orders.values()].filter((o) => o.symbol === 'BTCUSDT');
    expect(btcOrders.map((o) => o.clientOrderId)).toEqual([
      'te-20261216-BTCUSDT-o001',
      'te-20261216-BTCUSDT-o002',
      'te-20261216-BTCUSDT-o003',
    ]);
    // Long BTC stop 4 × 3 % below the mark, short ETH stop above.
    expect(h.exchange.workingStops('BTCUSDT')[0].triggerPrice).toBe(44_000);
    expect(h.exchange.workingStops('ETHUSDT')[0].triggerPrice).toBe(2_240);
    expect(h.events('trend_ensemble_live_tracking')).toHaveLength(1);
    expect(h.store.tracking()[0]).toMatchObject({ cycle: '20261216', status: 'COMPLETE' });
    expect(pendingIntents(h.store.journal())).toEqual([]);

    const ordersBefore = h.exchange.orders.size;
    expect((await live.runCycle()).status).toBe('UP_TO_DATE');
    // A restart (new instance, same files) does not trade the same cycle again.
    expect((await h.make().runCycle()).status).toBe('UP_TO_DATE');
    expect(h.exchange.orders.size).toBe(ordersBefore);
  });

  it('honours the no-trade band and resizes only outside it; flips are close + open', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, TARGETS);
    const live = h.make();
    await live.runCycle();
    const before = h.exchange.orders.size;
    // BTC 0.5 → 0.55 (inside 25 %), ETH -0.3 → +0.2 (flip), DOGE 0.2 → 0.05 (reduce).
    h.state.paper = paperDay(D1 + DAY, { BTCUSDT: 0.55, ETHUSDT: 0.2, DOGEUSDT: 0.05 });
    expect((await live.runCycle()).status).toBe('PROCESSED');
    const newOrders = [...h.exchange.orders.values()].slice(before);
    expect(newOrders.some((o) => o.symbol === 'BTCUSDT')).toBe(false);
    const eth = newOrders.filter((o) => o.symbol === 'ETHUSDT');
    expect(eth.map((o) => [o.clientOrderId, o.side, o.reduceOnly])).toEqual([
      // 3000 USDT close over the 2000 cap → 2 reduce-only slices, then the open.
      ['te-20261217-ETHUSDT-c001', 'BUY', true],
      ['te-20261217-ETHUSDT-c002', 'BUY', true],
      ['te-20261217-ETHUSDT-o003', 'BUY', false],
    ]);
    expect(h.qty('ETHUSDT')).toBeCloseTo(1, 9);
    const doge = newOrders.filter((o) => o.symbol === 'DOGEUSDT');
    expect(doge.map((o) => [o.side, o.reduceOnly, o.executedQty])).toEqual([['SELL', true, 3_750]]);
    // Stops were refreshed: still exactly one per position, ETH now protects a long.
    expect(h.exchange.workingStops('ETHUSDT')).toHaveLength(1);
    expect(h.exchange.workingStops('ETHUSDT')[0].side).toBe('SELL');
  });

  it('completes partial fills (EXPIRED remainder) in a second pass', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 0.2, ETHUSDT: 0, DOGEUSDT: 0 });
    h.exchange.inject('submitPortfolioOrderOnce', { type: 'partial', ratio: 0.5 });
    const result = await h.make().runCycle();
    expect(result.status).toBe('PROCESSED');
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.04, 9);
    const orders = [...h.exchange.orders.values()].filter((o) => o.symbol === 'BTCUSDT');
    expect(orders.map((o) => [o.status, o.executedQty])).toEqual([
      ['EXPIRED', 0.02],
      ['FILLED', 0.02],
    ]);
    expect(h.events('trend_live_order').some((e) => (e.context as any).outcome === 'PARTIAL')).toBe(
      true,
    );
  });

  it('never double-sends across an ambiguous send and a restart', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 0.2, ETHUSDT: 0, DOGEUSDT: 0 });
    // The send times out AFTER Binance executed it, and the immediate lookups fail too.
    h.exchange.inject('submitPortfolioOrderOnce', { type: 'timeout', executed: true });
    h.exchange.inject('readPortfolioOrder', { type: 'timeout', executed: false }, 3);
    const first = await h.make().runCycle();
    expect(first).toMatchObject({ status: 'NOT_READY', detail: { reason: 'AMBIGUOUS_ORDER' } });
    expect(pendingIntents(h.store.journal()).map((i) => i.clientOrderId)).toEqual([
      'te-20261216-BTCUSDT-o001',
    ]);
    // "Restart": a fresh executor reconciles the journaled intent by clientOrderId first.
    const second = await h.make().runCycle();
    expect(second.status).toBe('PROCESSED');
    const buys = [...h.exchange.orders.values()].filter((o) => o.symbol === 'BTCUSDT');
    expect(buys).toHaveLength(1);
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.04, 9);
  });

  it('treats an order still unknown after the grace period as never accepted, then resends with a new id', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 0.2, ETHUSDT: 0, DOGEUSDT: 0 });
    h.exchange.inject('submitPortfolioOrderOnce', { type: 'timeout', executed: false });
    const live = h.make();
    expect((await live.runCycle()).status).toBe('NOT_READY');
    expect((await live.runCycle()).status).toBe('NOT_READY'); // still young
    h.clock.t += 61_000;
    expect((await live.runCycle()).status).toBe('PROCESSED');
    const ids = [...h.exchange.orders.values()].map((o) => o.clientOrderId);
    expect(ids).toEqual(['te-20261216-BTCUSDT-o002']);
    expect(h.events('trend_live_order_never_accepted')).toHaveLength(1);
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.04, 9);
  });

  it('skips legs below the minimum notional instead of sending them (-4164)', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 0.005, ETHUSDT: 0, DOGEUSDT: 0.1 });
    await h.make().runCycle();
    expect(h.exchange.position('BTCUSDT')).toBeNull();
    expect(h.qty('DOGEUSDT')).toBe(2_500);
    const plan = h.events('trend_live_plan')[0].context as any;
    expect(plan.symbols.find((s: any) => s.symbol === 'BTCUSDT')).toMatchObject({
      action: 'HOLD',
      skipped: 'BELOW_MIN_NOTIONAL',
    });
    expect(h.events('trend_live_order_rejected')).toHaveLength(0);
  });

  it('kill switch: drawdown beyond the limit flattens the book and halts it until reset', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 1, ETHUSDT: 0, DOGEUSDT: 0 });
    const live = h.make();
    await live.runCycle();
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.2, 9);
    // -30 % on a 1x long book. The emergency stop (-12 %) would fire first on the way down;
    // remove it to test the kill switch alone (e.g. a gap through a cancelled stop).
    for (const stop of h.exchange.workingStops('BTCUSDT')) stop.status = 'CANCELED';
    h.exchange.setMarkPrice('BTCUSDT', 35_000);
    expect(await live.monitor()).toBe('HALTED');
    expect(h.exchange.position('BTCUSDT')).toBeNull();
    expect(h.store.loadHalt()).toMatchObject({ halted: true, reason: 'MAX_DRAWDOWN' });
    expect(h.events('trend_live_kill_switch')).toHaveLength(1);
    // Risk events go to the alerts channel, not the reports channel.
    expect(h.alerts.some((n) => n.includes('kill switch'))).toBe(true);
    expect(h.notes.some((n) => n.includes('kill switch'))).toBe(false);
    const killOrder = [...h.exchange.orders.values()].at(-1)!;
    expect(killOrder.clientOrderId).toMatch(/-k\d{3}$/);
    expect(killOrder.reduceOnly).toBe(true);

    // Halted: no cycle trades, even on a new day and after a restart.
    h.state.paper = paperDay(D1 + DAY, { BTCUSDT: 1, ETHUSDT: 0, DOGEUSDT: 0 });
    expect((await h.make().runCycle()).status).toBe('HALTED');
    expect(h.exchange.position('BTCUSDT')).toBeNull();

    // `risk:reset -- --trend` clears the latch; the peak restarts from the current equity.
    h.store.saveHalt({ halted: false, resetAtMs: h.clock.t, resetReason: 'test', resetActor: 't' });
    const after = await h.make().runCycle();
    expect(after.status).toBe('PROCESSED');
    expect(h.events('trend_live_halt_reset_applied')).toHaveLength(1);
    expect(h.exchange.position('BTCUSDT')).not.toBeNull();
  });

  it('detects a triggered emergency stop between rebalances', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 0.5, ETHUSDT: 0, DOGEUSDT: 0 });
    const live = h.make();
    await live.runCycle();
    h.exchange.setMarkPrice('BTCUSDT', 43_000); // below 44000: the venue fires the stop
    expect(h.exchange.position('BTCUSDT')).toBeNull();
    expect(await live.monitor()).toBe('UP_TO_DATE');
    expect(h.events('trend_live_emergency_stop_triggered')).toHaveLength(1);
    expect(h.alerts.some((n) => n.includes('stop de emergencia EJECUTADO'))).toBe(true);
    expect(h.notes.some((n) => n.includes('stop de emergencia EJECUTADO'))).toBe(false);
  });

  it('after downtime executes only the latest day targets', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 0.2, ETHUSDT: 0, DOGEUSDT: 0 });
    const live = h.make();
    await live.runCycle();
    h.clock.t += 3 * DAY;
    h.state.paper = paperDay(D1 + 3 * DAY, { BTCUSDT: -0.2, ETHUSDT: 0.1, DOGEUSDT: 0 });
    const result = await live.runCycle();
    expect(result).toMatchObject({ status: 'PROCESSED', cycle: '20261219' });
    expect(h.events('trend_live_catch_up')).toHaveLength(1);
    expect(h.qty('BTCUSDT')).toBeCloseTo(-0.04, 9);
    expect(h.qty('ETHUSDT')).toBeCloseTo(0.5, 9);
    const cycles = new Set(
      h.store
        .journal()
        .filter((r): r is TrendOrderIntent => r.type === 'INTENT')
        .map((r) => r.cycle),
    );
    expect([...cycles]).toEqual(['20261216', '20261219']);
  });

  it('handles -2019 (margin insufficient): reductions still run, increases stop, cycle INCOMPLETE', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 0.2, ETHUSDT: 0, DOGEUSDT: 0.2 });
    const live = h.make();
    await live.runCycle();
    h.state.paper = paperDay(D1 + DAY, { BTCUSDT: 0.6, ETHUSDT: 0, DOGEUSDT: 0.05 });
    // Reductions go first: the DOGE reduce-only leg fills, the BTC increase gets -2019.
    h.exchange.inject('submitPortfolioOrderOnce', { type: 'none' });
    h.exchange.inject('submitPortfolioOrderOnce', { type: 'error', code: -2019, status: 400 });
    const result = await live.runCycle();
    expect(result).toMatchObject({ status: 'PROCESSED', detail: { status: 'INCOMPLETE' } });
    expect(h.qty('DOGEUSDT')).toBe(1_250);
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.04, 9);
    expect(h.events('trend_live_margin_insufficient')).toHaveLength(1);
    expect((await live.runCycle()).status).toBe('UP_TO_DATE');
  });

  it('pre-checks the available balance: no openings when margin would not suffice', async () => {
    const h = harness({ wallet: 1_000 });
    h.state.paper = paperDay(D1, TARGETS);
    const result = await h.make().runCycle();
    expect(result).toMatchObject({ status: 'PROCESSED', detail: { status: 'INCOMPLETE' } });
    expect(h.events('trend_live_insufficient_balance').length).toBeGreaterThan(0);
    expect(h.exchange.orders.size).toBe(0);
  });

  it('daily loss stop blocks increases for the rest of the UTC day', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, { BTCUSDT: 0.5, ETHUSDT: 0, DOGEUSDT: 0 });
    const live = h.make();
    await live.runCycle();
    h.exchange.setMarkPrice('BTCUSDT', 45_000); // -10 % on 0.5x: -5 % of capital
    h.state.paper = paperDay(D1 + DAY, { BTCUSDT: 0.9, ETHUSDT: 0, DOGEUSDT: 0.2 });
    await live.runCycle();
    expect(h.events('trend_live_daily_loss_stop')).toHaveLength(1);
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.1, 9);
    expect(h.exchange.position('DOGEUSDT')).toBeNull();
  });

  it('limit_ioc orders are priced at mid ± the bps cap', async () => {
    const h = harness({ settings: { orderType: 'limit_ioc', limitIocMaxBps: 10 } });
    h.state.paper = paperDay(D1, { BTCUSDT: 0.2, ETHUSDT: 0, DOGEUSDT: 0 });
    await h.make().runCycle();
    const intent = h.store.journal().find((r) => r.type === 'INTENT') as TrendOrderIntent;
    expect(intent).toMatchObject({ orderType: 'LIMIT_IOC', price: 50_050 });
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.04, 9);
  });

  it('testnet test cycles run every N ms and can flip the targets', async () => {
    const h = harness({
      settings: { testRebalanceEveryMs: 60_000, testFlipTargetsEveryCycle: true },
    });
    h.state.paper = paperDay(D1, { BTCUSDT: 0.2, ETHUSDT: 0, DOGEUSDT: 0 });
    h.clock.t = Math.floor(h.clock.t / 120_000) * 120_000; // even bucket: not flipped
    const live = h.make();
    await live.runCycle();
    expect(h.qty('BTCUSDT')).toBeCloseTo(0.04, 9);
    h.clock.t += 60_000; // odd bucket: flipped
    await live.runCycle();
    expect(h.qty('BTCUSDT')).toBeCloseTo(-0.04, 9);
    expect(h.store.tracking().map((t) => t.cycle)).toHaveLength(2);
  });

  it('refuses to exist outside testnet', () => {
    const h = harness();
    expect(() => harness({ environment: 'mainnet' }).make()).toThrow(TREND_LIVE_MAINNET_REFUSAL);
    expect(h.make()).toBeInstanceOf(TrendLiveExecutor);
  });

  it('T-1: a cycle that arrives while the monitor runs waits for it, then executes', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, TARGETS);
    const live = h.make();
    expect((await live.runCycle()).status).toBe('PROCESSED');
    // Next day: new targets. The monitor is mid-way (its account read is slow, ~10-15 s on
    // testnet with 12 symbols) when the scheduled cycle arrives.
    h.clock.t += DAY;
    h.state.paper = paperDay(D1 + DAY, { BTCUSDT: -0.5, ETHUSDT: 0.3, DOGEUSDT: 0 });
    const read = h.exchange.readPortfolioAccount.bind(h.exchange);
    let releaseMonitor!: () => void;
    const monitorBlocked = new Promise<void>((resolve) => (releaseMonitor = resolve));
    let gate = true;
    const timeline: string[] = [];
    h.exchange.readPortfolioAccount = async (symbols) => {
      if (gate) {
        gate = false;
        timeline.push('monitor:read:start');
        await monitorBlocked;
        timeline.push('monitor:read:end');
      } else timeline.push('read');
      return read(symbols);
    };
    const serverTime = h.exchange.getServerTime.bind(h.exchange);
    h.exchange.getServerTime = async () => {
      timeline.push('serverTime');
      return serverTime();
    };
    const monitor = live.monitor();
    await new Promise((resolve) => setImmediate(resolve));
    expect(timeline).toContain('monitor:read:start');
    const cycle = live.runCycle();
    await new Promise((resolve) => setImmediate(resolve));
    // The cycle has not touched the venue while the monitor holds the book.
    const before = timeline.length;
    await new Promise((resolve) => setImmediate(resolve));
    expect(timeline.length).toBe(before);
    expect(timeline.at(-1)).toBe('monitor:read:start');
    releaseMonitor();
    expect(await monitor).toBe('UP_TO_DATE');
    const result = await cycle;
    expect(result).toMatchObject({ status: 'PROCESSED', cycle: '20261217' });
    // No overlap: every call of the cycle comes after the monitor finished.
    const monitorEnd = timeline.indexOf('monitor:read:end');
    expect(timeline.lastIndexOf('serverTime')).toBeGreaterThan(monitorEnd);
    expect(h.qty('BTCUSDT')).toBeCloseTo(-0.1, 9);
    expect(h.qty('ETHUSDT')).toBeCloseTo(1.5, 9);
    const outcome = h.events('trend_live_cycle_result').at(-1)!;
    expect(outcome).toMatchObject({ level: 'info' });
    expect(outcome.context).toMatchObject({ status: 'PROCESSED', cycle: '20261217' });
    expect(
      (outcome.context as { waitedForMonitorMs: number }).waitedForMonitorMs,
    ).toBeGreaterThanOrEqual(0);
  });

  it('a monitor tick during a cycle is skipped (the cycle maintains the stops itself)', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, TARGETS);
    const live = h.make();
    const cycle = live.runCycle();
    expect(await live.monitor()).toBe('BUSY');
    expect((await cycle).status).toBe('PROCESSED');
    expect(await live.monitor()).toBe('UP_TO_DATE');
  });

  it('logs every cycle outcome once at info (PROCESSED, UP_TO_DATE, HALTED)', async () => {
    const h = harness();
    h.state.paper = paperDay(D1, TARGETS);
    const live = h.make();
    await live.runCycle();
    await live.runCycle();
    h.store.saveHalt({ halted: true, reason: 'MAX_DRAWDOWN', atMs: h.clock.t });
    await live.runCycle();
    const outcomes = h.events('trend_live_cycle_result');
    expect(outcomes.map((e) => e.level)).toEqual(['info', 'info', 'info']);
    expect(outcomes.map((e) => (e.context as { status: string }).status)).toEqual([
      'PROCESSED',
      'UP_TO_DATE',
      'HALTED',
    ]);
    expect(outcomes[1].context).toMatchObject({ cycle: '20261216' });
    expect(outcomes[2].context).toMatchObject({ detail: { reason: 'MAX_DRAWDOWN' } });
  });

  it('refuses hedge mode', async () => {
    const h = harness();
    (h.exchange as any).hedgeMode = true;
    h.state.paper = paperDay(D1, TARGETS);
    expect((await h.make().runCycle()).status).toBe('DISABLED');
    expect(h.exchange.orders.size).toBe(0);
  });
});
