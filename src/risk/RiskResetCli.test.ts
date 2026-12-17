import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { locateLedger, runRiskReset, runTrendRiskReset } from './RiskResetCli';
import { TrendLiveStore } from '../strategies/trend-ensemble/application/TrendLiveStore';
import { MicroBurstNetLossLedger } from '../persistence/MicroBurstNetLossLedger';
import { microNetLossLedgerPath } from '../bootstrap/MicroNetLossComposition';
import Database from 'better-sqlite3';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function haltedLedger(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-reset-'));
  dirs.push(dir);
  const databasePath = path.join(dir, 'ledger.sqlite');
  const ledger = new MicroBurstNetLossLedger({
    databasePath,
    account: 'binance-key-synthetic',
    environment: 'testnet',
  });
  ledger.close();
  // Simulate a latched halt as produced by three verified net losses.
  const db = new Database(databasePath);
  db.prepare('UPDATE micro_loss_state SET halted = 1, streak = 3 WHERE id = 1').run();
  db.close();
  return databasePath;
}

describe('npm run risk:reset', () => {
  it('reports status without changing anything', () => {
    const databasePath = haltedLedger();
    const outcome = runRiskReset({ databasePath, actor: 'test', statusOnly: true });
    expect(outcome).toMatchObject({ action: 'STATUS', before: { halted: true } });
    expect(runRiskReset({ databasePath, actor: 'test', statusOnly: true }).before.halted).toBe(
      true,
    );
  });

  it('requires a reason, clears the halt and is idempotent', () => {
    const databasePath = haltedLedger();
    expect(() => runRiskReset({ databasePath, actor: 'test', statusOnly: false })).toThrow(
      /reason is required/,
    );
    const outcome = runRiskReset({
      databasePath,
      reason: 'reviewed losses',
      actor: 'cli:test',
      statusOnly: false,
    });
    expect(outcome).toMatchObject({
      action: 'RESET',
      before: { halted: true, blockedReason: 'CONSECUTIVE_NET_LOSSES_LATCHED' },
      after: { halted: false, blockedReason: null },
    });
    expect(
      runRiskReset({ databasePath, reason: 'again', actor: 'cli:test', statusOnly: false }).action,
    ).toBe('NOT_HALTED');
    const audit = new MicroBurstNetLossLedger({
      databasePath,
      account: 'binance-key-synthetic',
      environment: 'testnet',
    });
    expect(audit.commandHistory()[0]).toMatchObject({
      action: 'RESET_LOSS_HALT',
      reason: 'reviewed losses',
      actor: 'cli:test',
    });
    audit.close();
  });

  it('clears symbol blocks even without a halt and never shortens an active block', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-reset-blocks-'));
    dirs.push(dir);
    const databasePath = path.join(dir, 'ledger.sqlite');
    const ledger = new MicroBurstNetLossLedger({
      databasePath,
      account: 'binance-key-synthetic',
      environment: 'testnet',
    });
    const now = 1_000_000;
    ledger.blockSymbol({
      symbol: 'SOLUSDT',
      blockedAtMs: now,
      blockedUntilMs: now + 5_000,
      reason: 'A',
    });
    ledger.blockSymbol({
      symbol: 'SOLUSDT',
      blockedAtMs: now,
      blockedUntilMs: now + 1_000,
      reason: 'B',
    });
    ledger.blockSymbol({
      symbol: 'XRPUSDT',
      blockedAtMs: 0,
      blockedUntilMs: 10,
      reason: 'EXPIRED',
    });
    ledger.close();
    const status = runRiskReset({ databasePath, actor: 'test', statusOnly: true, now: () => now });
    expect(status.symbolBlocks).toEqual([
      { symbol: 'SOLUSDT', blockedAtMs: now, blockedUntilMs: now + 5_000, reason: 'A' },
    ]);
    const reset = runRiskReset({
      databasePath,
      reason: 'reviewed stop failure',
      actor: 'cli:test',
      statusOnly: false,
      now: () => now,
    });
    expect(reset).toMatchObject({
      action: 'RESET',
      before: { halted: false },
      clearedSymbols: ['SOLUSDT'],
    });
    expect(
      runRiskReset({ databasePath, reason: 'again', actor: 'x', statusOnly: false, now: () => now })
        .action,
    ).toBe('NOT_HALTED');
  });

  it('locates the ledger from the API key or the single file for the environment', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-reset-locate-'));
    dirs.push(cwd);
    const expected = microNetLossLedgerPath('synthetic-key', true, cwd).databasePath;
    expect(locateLedger({ apiKey: 'synthetic-key', environment: 'testnet', dataDir: cwd })).toBe(
      expected,
    );
    expect(() => locateLedger({ apiKey: '', environment: 'testnet', dataDir: cwd })).toThrow(
      /No testnet ledger/,
    );
    fs.mkdirSync(path.dirname(expected), { recursive: true });
    fs.writeFileSync(expected, '');
    expect(locateLedger({ apiKey: '', environment: 'testnet', dataDir: cwd })).toBe(expected);
    expect(
      locateLedger({
        explicitPath: '/tmp/x.sqlite',
        apiKey: '',
        environment: 'mainnet',
        dataDir: cwd,
      }),
    ).toBe('/tmp/x.sqlite');
  });
});

describe('risk:reset --trend', () => {
  it('shows and clears the trend live kill-switch latch, requiring a reason', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-reset-trend-'));
    dirs.push(dataDir);
    const store = new TrendLiveStore(path.join(dataDir, 'trend-ensemble', 'live'));
    expect(runTrendRiskReset({ dataDir, actor: 't', statusOnly: false }).action).toBe('NOT_HALTED');
    store.saveHalt({ halted: true, reason: 'MAX_DRAWDOWN', atMs: 1 });
    expect(runTrendRiskReset({ dataDir, actor: 't', statusOnly: true })).toMatchObject({
      action: 'STATUS',
      before: { halted: true, reason: 'MAX_DRAWDOWN' },
    });
    expect(() => runTrendRiskReset({ dataDir, actor: 't', statusOnly: false })).toThrow(/reason/);
    const outcome = runTrendRiskReset({
      dataDir,
      actor: 'owner',
      reason: 'reviewed',
      statusOnly: false,
      now: () => 42,
    });
    expect(outcome.action).toBe('RESET');
    expect(store.loadHalt()).toMatchObject({
      halted: false,
      reason: 'MAX_DRAWDOWN',
      resetAtMs: 42,
      resetReason: 'reviewed',
      resetActor: 'owner',
    });
  });
});
