/**
 * Regressions for the testnet validation run of 2026-12 (docs/testnet-validation-2026-12.md),
 * reproduced end to end against the in-memory simulator configured to behave like the
 * testnet did: server clock ahead of the host, REST entry prices rounded differently
 * from the stream, a definitive stop rejection, a manual close.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeBinanceExchange, type FakeBinanceExchangeOptions } from './FakeBinanceExchange';
import {
  SIM_SYMBOL,
  elapse,
  settle,
  startSimulatedBot,
  useSimClock,
  type SimulatedBot,
} from './SimulatedBot';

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

async function boot(options: Partial<FakeBinanceExchangeOptions> = {}) {
  useSimClock();
  const exchange = new FakeBinanceExchange({
    symbols: { [SIM_SYMBOL]: { price: 100 } },
    walletUsdt: 1_000,
    ...options,
  });
  const bot = await startSimulatedBot({ exchange });
  running.push(bot);
  dirs.push(bot.dir);
  return bot;
}

function closedRows(bot: SimulatedBot): Array<Record<string, any>> {
  const dir = `${bot.logsDir}/trade-history`;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((file) => file.startsWith('trades-'))
    .flatMap((file) => fs.readFileSync(`${dir}/${file}`, 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.status === 'CLOSED');
}

function denials(bot: SimulatedBot): unknown[] {
  return [
    ...bot.logged('micro_burst_live_entry_denied'),
    ...bot.logged('micro_burst_live_entry_not_opened'),
  ].flatMap((entry) => [entry.context?.reason, entry.context?.reasonDetail]);
}

describe('e2e testnet 2026-12 regressions', () => {
  it('F3: server clock 200 ms ahead of the host still opens (evidence aged on the exchange clock)', async () => {
    const bot = await boot({ serverClockOffsetMs: 200 });
    expect(await settle(bot.open())).toBe(true);
    expect(bot.exchange.position(SIM_SYMBOL)).not.toBeNull();
    expect(denials(bot)).toEqual([]);
  });

  it('F7: stream/REST entry-price rounding does not stop the unprotected close', async () => {
    const bot = await boot({ restEntryPriceRoundingDelta: 1e-9 });
    bot.exchange.inject('sendStopCloseOnce', { type: 'error', code: -2021 });
    expect(await settle(bot.open())).toBe(false);
    // Closed at once, never left open without a stop.
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    expect(bot.logged('micro_burst_unprotected_position_closed')).toHaveLength(1);
    expect(bot.logged('micro_close_identity_mismatch')).toHaveLength(0);
  });

  it('F7: stream/REST entry-price rounding does not block stop supervision or the policy exit', async () => {
    const bot = await boot({ restEntryPriceRoundingDelta: 1e-9 });
    expect(await settle(bot.open())).toBe(true);
    expect(bot.exchange.workingStops(SIM_SYMBOL)).toHaveLength(1);
    await settle(bot.supervise());
    expect(bot.state().microProtectionBlocked).not.toBe(true);
    // The next observation comes one supervision tick later: the exit policy ignores an
    // observation that does not advance past the previous one (nonAdvancingObservation).
    await elapse(2_000);
    bot.exchange.setMarkPrice(SIM_SYMBOL, 101.6);
    await settle(bot.supervise());
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
  });

  it('F8: after a protection-failure close and risk:reset, entries are admitted again', async () => {
    const bot = await boot();
    bot.exchange.inject('sendStopCloseOnce', { type: 'error', code: -2021 });
    expect(await settle(bot.open())).toBe(false);
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    // The identified entry order was closed: nothing is ambiguous any more.
    expect(bot.state().marketOpenAmbiguous).not.toBe(true);
    await settle(bot.reconcile());
    expect(await settle(bot.open())).toBe(false);
    expect(denials(bot)).toContain('SYMBOL_BLOCKED_AFTER_STOP_FAILURE');
    // Operator: npm run risk:reset (clears the symbol block in the ledger).
    bot.composed.microNetLossLedger!.clearSymbolBlocks({
      reason: 'testnet session 3',
      actor: 'operator',
      nowMs: Date.now(),
    });
    await settle(bot.reconcile());
    expect(bot.trading.runtime.getRuntimeSnapshot().entryMutationBlockedReason).toBeUndefined();
    expect(await settle(bot.open())).toBe(true);
    expect(denials(bot)).not.toContain('STOP_MUTATION_PENDING');
    expect(denials(bot)).not.toContain('ENTRY_MUTATION_PENDING');
    expect(denials(bot)).not.toContain('MARKET_OPEN_AMBIGUOUS');
  });

  it('N1: the venue answers the refused stop lookup with -2013 and entries are admitted again', async () => {
    const bot = await boot();
    bot.exchange.inject('sendStopCloseOnce', { type: 'error', code: -2021 });
    expect(await settle(bot.open())).toBe(false);
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    // Faithful venue: the refused stop does not exist (HTTP 400 -2013), it is not null.
    await expect(
      bot.exchange.readStopCloseState({
        symbol: SIM_SYMBOL,
        side: 'LONG',
        positionSide: 'BOTH',
        triggerPrice: 99,
        closePosition: true,
        workingType: 'MARK_PRICE',
        clientOrderId: `bot_sl_${'0'.repeat(28)}`,
      }),
    ).rejects.toMatchObject({ code: -2013, status: 400 });
    bot.composed.microNetLossLedger!.clearSymbolBlocks({
      reason: 'testnet session 3 (re-run)',
      actor: 'operator',
      nowMs: Date.now(),
    });
    // Two loop passes: settlement, then retirement of the refused stop's mutation.
    for (let i = 0; i < 2; i += 1) await settle(bot.reconcile());
    expect(bot.logged('stop_retirement_lookup_failed')).toHaveLength(0);
    expect(bot.trading.runtime.getRuntimeSnapshot().entryMutationBlockedReason).toBeUndefined();
    expect(await settle(bot.open())).toBe(true);
    expect(denials(bot)).not.toContain('STOP_MUTATION_PENDING');
  });

  it('N2: a SHORT stop at 45700.2 (tick 0.1) is recognised as its own on every supervision', async () => {
    const bot = await boot({
      symbols: {
        [SIM_SYMBOL]: { price: 45_480, filters: { tickSize: 0.1, pricePrecision: 1 } },
      },
    });
    expect(
      await settle(
        bot.open({ side: 'SHORT', structuralStopPrice: 45700.2, destinationPrice: 44_800 }),
      ),
    ).toBe(true);
    const [stop] = bot.exchange.workingStops(SIM_SYMBOL);
    expect(stop.triggerPrice).toBe(45700.2);
    for (let i = 0; i < 3; i += 1) await settle(bot.supervise());
    expect(bot.logged('micro_stop_supervision_unknown')).toHaveLength(0);
    expect(bot.state().microProtectionBlocked).not.toBe(true);
    expect(bot.exchange.workingStops(SIM_SYMBOL)).toHaveLength(1);
  });

  it('F9: a manual close is reconciled from the fills and recorded as an external close', async () => {
    const bot = await boot();
    expect(await settle(bot.open())).toBe(true);
    await settle(bot.reconcile());
    bot.exchange.setMarkPrice(SIM_SYMBOL, 100.3);
    // Operator closes by hand and cancels the stop (Binance UI / flat.js --close).
    const manualOrderId = bot.exchange.closeExternally(SIM_SYMBOL, { cancelStops: true });
    await settle(bot.supervise());
    expect(bot.state()).toMatchObject({
      mode: 'IDLE',
      microBurstPnlUnverified: true,
      lastExitReason: 'MICRO_FLAT_ACCOUNTING_PENDING',
    });
    for (let i = 0; i < 4; i += 1) await settle(bot.reconcile());
    expect(bot.state()).toMatchObject({
      microBurstPnlUnverified: false,
      lastExitReason: 'MICRO_EXTERNAL_CLOSE_VERIFIED',
      microBurstSettlement: { closeOrderIds: [manualOrderId] },
    });
    const [attributed] = bot.logged('micro_burst_external_close_attributed');
    expect(attributed.context).toMatchObject({ closeOrderIds: [manualOrderId] });
    const fees = bot.exchange.trades.reduce((sum, t) => sum + t.commission, 0);
    const gross = bot.exchange.trades.reduce((sum, t) => sum + t.realizedPnl, 0);
    const [verified] = bot.logged('micro_burst_net_settlement_verified');
    expect(verified.context?.netPnlUsdt).toBeCloseTo(gross - fees, 6);
    expect(await settle(bot.open())).toBe(true);
  });

  it('F9: an unattributable manual close stays blocked and is escalated once', async () => {
    const bot = await boot();
    expect(await settle(bot.open())).toBe(true);
    await settle(bot.reconcile());
    // Someone closes by hand AND trades the symbol again in between: not attributable.
    bot.exchange.closeExternally(SIM_SYMBOL, { cancelStops: true });
    bot.exchange.openExternalPosition(SIM_SYMBOL, 'LONG', 1);
    bot.exchange.closeExternally(SIM_SYMBOL);
    await settle(bot.supervise());
    for (let i = 0; i < 190; i += 1) await settle(bot.reconcile());
    expect(bot.state().microBurstPnlUnverified).toBe(true);
    expect(bot.logged('micro_burst_external_close_unattributed')).toHaveLength(1);
    expect(
      bot.alerts.filter((alert) => alert.includes('Micro: cierre externo sin conciliar')),
    ).toHaveLength(1);
    expect(await settle(bot.open())).toBe(false);
  });
});

describe('e2e testnet 2026-12 re-run: venue shapes seen on testnet', () => {
  it('RESULT without avgPrice/cumQuote: the fill price comes from the identified lookup', async () => {
    const bot = await boot({ resultWithoutAvgPrice: true });
    expect(await settle(bot.open())).toBe(true);
    const position = bot.exchange.position(SIM_SYMBOL)!;
    expect(bot.state().lastEntryPrice).toBe(position.entryPrice);
    expect(bot.state().lastEntryPrice).toBeGreaterThan(0);
    expect(bot.exchange.workingStops(SIM_SYMBOL)).toHaveLength(1);
  });

  it('a triggered stop goes NEW → TRIGGERING → TRIGGERED → FINISHED; its MARKET order is bot_sl_', async () => {
    const bot = await boot();
    expect(await settle(bot.open())).toBe(true);
    const [stop] = bot.exchange.workingStops(SIM_SYMBOL);
    bot.exchange.setMarkPrice(SIM_SYMBOL, stop.triggerPrice - 0.05);
    expect(bot.exchange.position(SIM_SYMBOL)).toBeNull();
    expect(stop.statusHistory).toEqual(['NEW', 'TRIGGERING', 'TRIGGERED', 'FINISHED']);
    const market = [...bot.exchange.orders.values()].find((o) => o.orderId === stop.actualOrderId);
    expect(market).toMatchObject({ clientOrderId: stop.clientAlgoId, status: 'FILLED' });
    await settle(bot.supervise());
    await settle(bot.reconcile());
    expect(bot.state()).toMatchObject({ mode: 'IDLE' });
    expect(bot.logged('micro_burst_net_settlement_verified')).toHaveLength(1);
    // N4: the exit is labelled by what closed it (the bot's stop), not by its PnL sign.
    const closed = closedRows(bot);
    expect(closed).toHaveLength(1);
    expect(closed[0].metadata).toMatchObject({
      canonical_exit_type: 'STOP_LOSS',
      display_exit_label: 'STOP LOSS (SL)',
    });
  });

  it('a manual close without cancelling expires the closePosition stop (EXPIRED) and is reconciled', async () => {
    const bot = await boot();
    expect(await settle(bot.open())).toBe(true);
    await settle(bot.reconcile());
    const [stop] = bot.exchange.workingStops(SIM_SYMBOL);
    bot.exchange.closeExternally(SIM_SYMBOL);
    expect(stop.statusHistory).toEqual(['NEW', 'EXPIRED']);
    await settle(bot.supervise());
    for (let i = 0; i < 4; i += 1) await settle(bot.reconcile());
    expect(bot.state()).toMatchObject({
      microBurstPnlUnverified: false,
      lastExitReason: 'MICRO_EXTERNAL_CLOSE_VERIFIED',
    });
    expect(bot.trading.runtime.getRuntimeSnapshot().entryMutationBlockedReason).toBeUndefined();
    expect(await settle(bot.open())).toBe(true);
  });
});

describe('e2e testnet 2026-12 re-run: N5 records and log noise', () => {
  it('an unprotected close (-2021) settled by the ledger is in the trade history', async () => {
    const bot = await boot();
    bot.exchange.inject('sendStopCloseOnce', { type: 'error', code: -2021 });
    expect(await settle(bot.open())).toBe(false);
    for (let i = 0; i < 2; i += 1) await settle(bot.reconcile());
    expect(bot.logged('micro_burst_net_settlement_verified')).toHaveLength(1);
    expect(bot.logged('excluded_position_close_not_recorded')).toHaveLength(0);
    const closed = closedRows(bot);
    expect(closed).toHaveLength(1);
    expect(closed[0].pnl_usdt).toBeLessThan(0);
  });

  it('a normal entry does not log a recovery CONFLICT for its own projected trade', async () => {
    const bot = await boot();
    expect(await settle(bot.open())).toBe(true);
    for (let i = 0; i < 2; i += 1) await settle(bot.reconcile());
    const conflicts = bot
      .logged('entry_position_recovery')
      .filter((entry) => entry.context?.status === 'CONFLICT');
    expect(conflicts).toHaveLength(0);
  });
});
