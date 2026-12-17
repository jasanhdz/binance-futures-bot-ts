/**
 * End-to-end lifecycles of the real composition (bootstrap wiring, durable journals,
 * supervision, settlement, risk halts) against the in-memory Binance simulator.
 * Fake timers drive watchers, cooldowns and max-hold; see SimulatedBot.ts.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeBinanceExchange } from './FakeBinanceExchange';
import {
  SIM_SYMBOL,
  elapse,
  settle,
  startSimulatedBot,
  useSimClock,
  type SimulatedBot,
} from './SimulatedBot';
import type { TestConfigOverrides } from '../testConfig';

const running: SimulatedBot[] = [];
const dirs: string[] = [];

afterEach(async (context) => {
  if (process.env.SIM_TRACE && context.task.result?.state === 'fail')
    for (const bot of running)
      for (const entry of bot.logs.filter((l) => l.level !== 'debug'))
        process.stdout.write(
          `${entry.level} ${entry.atMs % 100_000} ${entry.message} ${JSON.stringify(entry.context ?? {}).slice(0, 400)}\n`,
        );
  for (const bot of running.splice(0)) await settle(bot.stop()).catch(() => undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function simExchange(price = 100) {
  return new FakeBinanceExchange({ symbols: { [SIM_SYMBOL]: { price } }, walletUsdt: 1_000 });
}

async function boot(
  options: { exchange?: FakeBinanceExchange; dir?: string; config?: TestConfigOverrides } = {},
) {
  // A restart (same dir) keeps the running simulated clock.
  if (!options.dir) useSimClock();
  const bot = await startSimulatedBot({ exchange: options.exchange ?? simExchange(), ...options });
  running.push(bot);
  if (!options.dir) dirs.push(bot.dir);
  return bot;
}

/** Denial reasons logged by MicroEntryExecutor for rejected entry attempts. */
function denials(bot: SimulatedBot): unknown[] {
  return [
    ...bot.logged('micro_burst_live_entry_denied'),
    ...bot.logged('micro_burst_live_entry_not_opened'),
  ].map((entry) => entry.context?.reason);
}

/** Opens a protected LONG at 100 and returns its persisted stop price. */
async function openProtected(bot: SimulatedBot): Promise<number> {
  expect(await settle(bot.open())).toBe(true);
  expect(bot.exchange.workingStops(SIM_SYMBOL)).toHaveLength(1);
  return bot.state().lastStopPrice!;
}

/** Drives the mark through the stop, then supervision and settlement. */
async function loseAtStop(bot: SimulatedBot): Promise<void> {
  const stop = await openProtected(bot);
  bot.exchange.setMarkPrice(SIM_SYMBOL, stop - 0.05);
  expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
  await settle(bot.supervise());
  await settle(bot.reconcile());
  expect(bot.state().mode).toBe('IDLE');
  bot.exchange.setMarkPrice(SIM_SYMBOL, 100);
  await elapse(1_000);
}

describe('e2e: entry, protection and exit by policy', () => {
  it('entry → stop confirmed → TARGET exit → verified net settlement', async () => {
    const bot = await boot();
    bot.exchange.resetCalls();
    expect(await settle(bot.open())).toBe(true);
    const opened = bot.state();
    expect(opened).toMatchObject({
      positionOwner: 'BOT',
      lastSide: 'LONG',
      mode: 'LONG_RIDE',
      lastStopPrice: 99.5,
    });
    expect(bot.exchange.position(SIM_SYMBOL)?.qtyAbs).toBe(opened.lastEntryQty);
    const [stop] = bot.exchange.workingStops(SIM_SYMBOL);
    expect(stop).toMatchObject({ triggerPrice: 99.5, closePosition: true, side: 'SELL' });
    expect(bot.logged('initial_stop_confirmed')).toHaveLength(1);
    // Initial stop REST budget: one send + one exact lookup, no open-order listing.
    expect(bot.exchange.calls).toMatchObject({
      marketOpen: 1,
      sendStopCloseOnce: 1,
      readStopCloseByClientOrderId: 1,
    });
    expect(bot.exchange.calls.listCloseOrdersForSide ?? 0).toBe(0);

    await elapse(30_000);
    const funding = bot.exchange.fundingTick(SIM_SYMBOL, 0.0001);
    expect(funding).toBeLessThan(0);
    bot.exchange.setMarkPrice(SIM_SYMBOL, 101.6);
    await settle(bot.supervise());
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    expect(bot.exchange.workingStops(SIM_SYMBOL)).toHaveLength(0);
    await settle(bot.reconcile());
    expect(bot.state()).toMatchObject({ mode: 'IDLE' });
    expect(bot.state().microBurstPnlUnverified).not.toBe(true);
    const [verified] = bot.logged('micro_burst_net_settlement_verified');
    expect(verified).toBeDefined();
    const ledger = bot.composed.microNetLossLedger!.snapshot();
    expect(ledger).toMatchObject({ consecutiveLosses: 0, halted: false, pendingSettlements: 0 });
    // The wallet moved by exactly gross PnL - fees + funding.
    const fees = bot.exchange.trades.reduce((sum, t) => sum + t.commission, 0);
    const gross = bot.exchange.trades.reduce((sum, t) => sum + t.realizedPnl, 0);
    expect(gross).toBeGreaterThan(0);
    expect(bot.exchange.wallet()).toBeCloseTo(1_000 + gross - fees + funding, 6);
  });

  it('partial entry fill: the stop covers what actually filled', async () => {
    const bot = await boot();
    bot.exchange.inject('marketOpen', { type: 'partial', ratio: 0.5 });
    expect(await settle(bot.open())).toBe(true);
    const position = bot.exchange.position(SIM_SYMBOL)!;
    expect(bot.state().lastEntryQty).toBe(position.qtyAbs);
    expect(bot.exchange.workingStops(SIM_SYMBOL)).toHaveLength(1);
    expect(bot.logged('entry_filled')[0].context).toMatchObject({ status: 'EXPIRED' });
  });

  it('stop triggered by the mark → protective fill → verified loss in the ledger', async () => {
    const bot = await boot();
    await loseAtStop(bot);
    expect(bot.exchange.accountEvents.map((e) => e.kind)).toContain('PROTECTIVE_FILL');
    expect(bot.composed.microNetLossLedger!.snapshot()).toMatchObject({
      consecutiveLosses: 1,
      halted: false,
    });
  });
});

describe('e2e: protection failures', () => {
  it('stop rejected (-2021) → immediate close + symbol block', async () => {
    const bot = await boot();
    bot.exchange.inject('sendStopCloseOnce', {
      type: 'error',
      code: -2021,
      message: 'Order would immediately trigger.',
    });
    expect(await settle(bot.open())).toBe(false);
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    const [closing] = bot.logged('micro_burst_unprotected_position_closing');
    expect(closing.context).toMatchObject({ reasonDetail: 'STOP_REJECTED_-2021' });
    // No exact lookup after a definitive rejection; no listing either.
    expect(bot.exchange.calls.readStopCloseByClientOrderId ?? 0).toBe(0);
    await settle(bot.reconcile());
    expect(await settle(bot.open())).toBe(false);
    expect(denials(bot)).toContain('SYMBOL_BLOCKED_AFTER_STOP_FAILURE');
    expect(bot.exchange.calls.marketOpen).toBe(1);
  });

  it('unconfirmed stop → closed within execution.max_unprotected_ms + block', async () => {
    const bot = await boot();
    bot.exchange.inject('sendStopCloseOnce', { type: 'timeout', executed: false });
    expect(await settle(bot.open(), { stepMs: 50 })).toBe(false);
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    // The watcher gives up exactly at max_unprotected_ms after the fill and the close is
    // the next mutation (the remaining slack is simulated time spent on real file I/O).
    const [entryFill, closeFill] = bot.exchange.trades;
    const [timeout] = bot.logged('initial_stop_unconfirmed_timeout');
    expect(timeout.context).toMatchObject({ unprotectedMs: 3_000 });
    expect(timeout.atMs - entryFill.time).toBe(3_000);
    expect(closeFill.time - entryFill.time).toBeLessThan(3_000 + 1_000);
    const [closing] = bot.logged('micro_burst_unprotected_position_closing');
    expect(closing.context).toMatchObject({ reasonDetail: 'STOP_UNCONFIRMED_TIMEOUT' });
    // The watcher only observes: a single send for the whole episode.
    expect(bot.exchange.calls.sendStopCloseOnce).toBe(1);
    expect(bot.exchange.calls.listCloseOrdersForSide ?? 0).toBeLessThanOrEqual(2);
    await settle(bot.reconcile());
    expect(await settle(bot.open())).toBe(false);
    expect(denials(bot)).toContain('SYMBOL_BLOCKED_AFTER_STOP_FAILURE');
  });

  it('stop confirmed only after max_unprotected_ms (slow lookup) → too late: close + block', async () => {
    // Testnet third run: the last lookup started before the 3 s limit and answered at 3.57 s.
    const bot = await boot();
    bot.exchange.inject('sendStopCloseOnce', { type: 'hidden', reads: 5 });
    for (let i = 0; i < 5; i += 1)
      bot.exchange.inject('readStopCloseByClientOrderId', { type: 'none' });
    bot.exchange.inject('readStopCloseByClientOrderId', { type: 'latency', ms: 1_070 });
    expect(await settle(bot.open(), { stepMs: 50 })).toBe(false);
    const [entryFill, closeFill] = bot.exchange.trades;
    const [late] = bot.logged('initial_stop_confirmed_late');
    expect(late.context).toMatchObject({ maxUnprotectedMs: 3_000 });
    expect((late.context as { unprotectedMs: number }).unprotectedMs).toBeGreaterThan(3_000);
    expect(bot.logged('initial_stop_confirmed_by_watcher')).toHaveLength(0);
    const [closing] = bot.logged('micro_burst_unprotected_position_closing');
    expect(closing.context).toMatchObject({ reasonDetail: 'STOP_UNCONFIRMED_TIMEOUT' });
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    expect(closeFill.time).toBeGreaterThan(entryFill.time);
    // The real stop (closePosition) does not outlive the position.
    expect(bot.exchange.workingStops(SIM_SYMBOL)).toHaveLength(0);
    expect(bot.exchange.calls.sendStopCloseOnce).toBe(1);
    await settle(bot.reconcile());
    expect(await settle(bot.open())).toBe(false);
    expect(denials(bot)).toContain('SYMBOL_BLOCKED_AFTER_STOP_FAILURE');
  });

  it('stop accepted but not yet visible → confirmed by the watcher, position kept', async () => {
    const bot = await boot();
    bot.exchange.inject('sendStopCloseOnce', { type: 'hidden', reads: 2 });
    expect(await settle(bot.open(), { stepMs: 50 })).toBe(true);
    expect(bot.logged('initial_stop_confirmed_by_watcher')).toHaveLength(1);
    expect(bot.exchange.position(SIM_SYMBOL)).not.toBeNull();
    expect(bot.exchange.calls.sendStopCloseOnce).toBe(1);
  });
});

describe('e2e: ambiguous entries', () => {
  it('timeout that executed → reconciled by clientOrderId and protected', async () => {
    const bot = await boot();
    bot.exchange.inject('marketOpen', { type: 'timeout', executed: true });
    expect(await settle(bot.open())).toBe(true);
    expect(bot.exchange.calls.marketOpen).toBe(1);
    expect(bot.exchange.calls.readMarketOpenByClientOrderId).toBeGreaterThanOrEqual(1);
    expect(bot.state()).toMatchObject({ positionOwner: 'BOT', mode: 'LONG_RIDE' });
    expect(bot.exchange.workingStops(SIM_SYMBOL)).toHaveLength(1);
  });

  it.each([
    ['timeout (not executed)', { type: 'timeout', executed: false } as const],
    ['-1021 timestamp outside recvWindow', { type: 'error', code: -1021 } as const],
  ])('%s → stays ambiguous, never resent, entries blocked', async (_label, fault) => {
    const bot = await boot();
    bot.exchange.inject('marketOpen', fault);
    expect(await settle(bot.open())).toBe(false);
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    expect(denials(bot)).toContain('MARKET_OPEN_AMBIGUOUS');
    expect(await settle(bot.open())).toBe(false);
    expect(bot.exchange.calls.marketOpen).toBe(1);
  });

  it('EXPIRED with zero fill → deterministic non-entry, next entry allowed', async () => {
    const bot = await boot();
    bot.exchange.inject('marketOpen', { type: 'expired' });
    expect(await settle(bot.open())).toBe(false);
    expect(bot.logged('entry_not_filled')).toHaveLength(1);
    expect(bot.state().marketOpenAmbiguous).not.toBe(true);
    expect(bot.trading.runtime.getRuntimeSnapshot().entryMutationBlockedReason).toBeUndefined();
    expect(await settle(bot.open())).toBe(true);
    expect(bot.exchange.calls.marketOpen).toBe(2);
  });

  it.each([
    ['429', { type: 'error', code: -1003, status: 429 } as const],
    ['418', { type: 'error', code: -1003, status: 418 } as const],
  ])('rate limit %s before the send → no order, no ambiguity', async (_label, fault) => {
    const bot = await boot();
    bot.exchange.inject('readMicroBurstEntryRisk', fault);
    expect(await settle(bot.open())).toBe(false);
    expect(bot.exchange.calls.marketOpen ?? 0).toBe(0);
    expect(bot.state().marketOpenAmbiguous).not.toBe(true);
    expect(await settle(bot.open())).toBe(true);
  });
});

describe('e2e: crash and restart', () => {
  it('fill reached the exchange, process died before the state flush → recovered and protected', async () => {
    const exchange = simExchange();
    const first = await boot({ exchange });
    exchange.inject('marketOpen', { type: 'hang', executed: true });
    void first.open();
    await settle(async () => {
      while (!exchange.position(SIM_SYMBOL)) await elapse(25, 25);
    });
    expect(first.state().positionOwner).not.toBe('BOT');
    first.crash();
    running.splice(running.indexOf(first), 1);

    const second = await boot({ exchange, dir: first.dir });
    // Startup reconciliation looked the entry up by clientOrderId and handed it to recovery.
    for (let i = 0; i < 20 && second.state().positionOwner !== 'BOT'; i += 1) {
      await elapse(10_000);
    }
    expect(second.state()).toMatchObject({ positionOwner: 'BOT', lastSide: 'LONG' });
    expect(exchange.workingStops(SIM_SYMBOL)).toHaveLength(1);
    expect(exchange.calls.marketOpen).toBe(1);
  });
});

describe('e2e: risk halts', () => {
  it('daily loss halt after a verified losing day', async () => {
    const bot = await boot({ config: { risk: { daily_loss_stop_pct: 0.004 } } });
    await loseAtStop(bot);
    expect(await settle(bot.open())).toBe(false);
    expect(denials(bot)).toContain('daily_loss_stop_reached');
    expect(bot.exchange.calls.marketOpen).toBe(1);
  });

  it('verified close is in the trade history: cooldown applies from the real exit time', async () => {
    const bot = await boot({ config: { risk: { min_cooldown_ms: 60_000 } } });
    await loseAtStop(bot);
    const history = fs
      .readdirSync(`${bot.logsDir}/trade-history`)
      .filter((file) => file.startsWith('trades-'))
      .flatMap((file) =>
        fs.readFileSync(`${bot.logsDir}/trade-history/${file}`, 'utf8').trim().split('\n'),
      )
      .map((line) => JSON.parse(line));
    const closed = history.filter((row) => row.status === 'CLOSED');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ mode: 'MICRO_LIVE', strategy: 'MICRO_BURST' });
    expect(closed[0].pnl_usdt).toBeLessThan(0);
    expect(await settle(bot.open())).toBe(false);
    expect(denials(bot)).toContain('cooldown_active');
    await elapse(60_000);
    expect(await settle(bot.open())).toBe(true);
  });

  it('consecutive net-loss halt latches in the ledger', async () => {
    const bot = await boot({
      config: { risk: { max_consecutive_losses: 2, daily_loss_stop_pct: 0.5 } },
    });
    await loseAtStop(bot);
    await loseAtStop(bot);
    expect(bot.composed.microNetLossLedger!.snapshot()).toMatchObject({
      consecutiveLosses: 2,
      halted: true,
    });
    expect(await settle(bot.open())).toBe(false);
    expect(denials(bot)).toContain('CONSECUTIVE_NET_LOSSES_LATCHED');
    expect(bot.exchange.calls.marketOpen).toBe(2);
  });
});
