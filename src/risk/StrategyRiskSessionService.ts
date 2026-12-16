import { StrategyRiskLedger, type StrategyRiskSnapshot } from './StrategyRiskLedger';
import { type StrategyId } from '../strategies/StrategyIdentity';
import type { ClosedTradeOutcome } from './ConsecutiveLossTracker';
import { type Logger } from '../observability/Logger';
import { type StateStore } from '../persistence/StateStore';

export interface StrategyRiskSessionServiceDeps {
  state: StateStore;
  logger: Logger;
  getTradingMode(): string;
  readClosedOutcomes(): Promise<ClosedTradeOutcome[]>;
  now?: () => number;
}

export interface StrategyRiskSessionSnapshot {
  tradesToday: number;
  /** Consecutive verified losses of the micro-burst strategy (strategy risk ledger). */
  consecutiveLosses: number;
  dailyStartBalance: number | null;
  dailyPnlPct?: number;
  lastTradeDayReset: number;
}

export interface ConfirmedStrategyOpen {
  strategyId: StrategyId;
  openedAt: number;
}

export interface StrategyCloseOutcome {
  strategyId: StrategyId;
  symbol: string;
  tradeId: string;
  pnlUsdt: number;
  closedAt: number;
  reason: string;
}

/** Owns process-session risk state and its durable daily/legacy recovery. */
export class StrategyRiskSessionService {
  private tradesToday = 0;
  private lastTradeDayReset = 0;
  private dailyStartBalance: number | null = null;
  private dailyPnlPct: number | undefined;
  private readonly strategyRiskLedger = new StrategyRiskLedger();
  private readonly now: () => number;

  constructor(private readonly deps: StrategyRiskSessionServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  snapshot(): StrategyRiskSessionSnapshot {
    return {
      tradesToday: this.tradesToday,
      consecutiveLosses: this.strategyRiskLedger.snapshot('MICRO_BURST', this.now())
        .consecutiveLosses,
      dailyStartBalance: this.dailyStartBalance,
      dailyPnlPct: this.dailyPnlPct,
      lastTradeDayReset: this.lastTradeDayReset,
    };
  }

  strategySnapshot(strategyId: StrategyId, now = this.now()): StrategyRiskSnapshot {
    return this.strategyRiskLedger.snapshot(strategyId, now);
  }

  timeSinceLastExitMs(strategyId: StrategyId, now = this.now()): number {
    return this.strategyRiskLedger.timeSinceLastExitMs(strategyId, now);
  }

  timeSinceLastLossMs(strategyId: StrategyId, now = this.now()): number {
    return this.strategyRiskLedger.timeSinceLastLossMs(strategyId, now);
  }

  initializeDailyStartBalance(balance: number, now = this.now()): void {
    if (this.dailyStartBalance !== null && this.dailyStartBalance > 0) return;
    this.dailyStartBalance = balance;
    this.persistDailyRiskState(now);
  }

  setDailyPnlPct(value: number | undefined): void {
    this.dailyPnlPct = value;
  }

  recordConfirmedOpen(input: ConfirmedStrategyOpen): StrategyRiskSnapshot {
    this.tradesToday += 1;
    const snapshot = this.strategyRiskLedger.recordOpen(input.strategyId, input.openedAt);
    this.persistDailyRiskState(input.openedAt);
    return snapshot;
  }

  recordStrategyClose(input: StrategyCloseOutcome): StrategyRiskSnapshot {
    return this.strategyRiskLedger.recordClose(
      input.strategyId,
      input.tradeId,
      input.pnlUsdt,
      input.closedAt,
    );
  }

  checkDailyReset(now = this.now()): void {
    const today = Math.floor(now / 86_400_000);
    if (today > this.lastTradeDayReset) {
      this.tradesToday = 0;
      this.dailyStartBalance = null;
      this.dailyPnlPct = undefined;
      this.lastTradeDayReset = today;
      this.strategyRiskLedger.resetDaily(now);
      this.persistDailyRiskState(now);
    }
  }

  async restore(): Promise<void> {
    try {
      const strategyOutcomes = await this.deps.readClosedOutcomes();
      this.strategyRiskLedger.restoreClosedOutcomes(strategyOutcomes);
      const now = this.now();
      const dailyRisk = this.deps.state.get().dailyRisk;
      this.lastTradeDayReset = Math.floor(now / 86_400_000);
      if (dailyRisk?.dayKey === this.lastTradeDayReset) {
        this.tradesToday = dailyRisk.tradesToday;
        this.dailyStartBalance = dailyRisk.dailyStartBalance ?? null;
        this.strategyRiskLedger.restoreDailyState(dailyRisk, now);
      }
      this.deps.logger.info('strategy_risk_session_restored', {
        processedClosedTrades: strategyOutcomes.length,
        source: 'CLOSED_TRADE_HISTORY',
      });
    } catch (error) {
      this.deps.logger.error('strategy_risk_session_recovery_failed', {
        error: String(error),
      });
      throw new Error('STRATEGY_RISK_SESSION_RECOVERY_FAILED', { cause: error });
    }
  }

  private persistDailyRiskState(now = this.now()): void {
    this.deps.state.set({
      dailyRisk: {
        ...this.strategyRiskLedger.dailyState(now),
        tradesToday: this.tradesToday,
        dailyStartBalance: this.dailyStartBalance,
      },
    });
  }
}
