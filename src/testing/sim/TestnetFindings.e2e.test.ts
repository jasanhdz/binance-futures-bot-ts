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
});
