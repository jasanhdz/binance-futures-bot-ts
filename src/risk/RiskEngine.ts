/**
 * RiskEngine: every "may we open a new position, and how big?" decision.
 *
 * - Admission (pure `evaluateAdmission`): position already open on the symbol,
 *   max open positions (across symbols, in-flight entries included), trades per
 *   day, the consecutive-loss halt latched by the net-loss ledger, cooldown since
 *   the last exit, liquidity data freshness/stress and the daily loss stop.
 * - Entry slots (`reserveEntry`): a synchronous per-symbol reservation so two
 *   symbols entering at the same moment cannot both pass `max_open_positions`.
 * - Sizing (`planPosition`): risk-per-trade sizing from `risk/PositionSizing.ts`.
 *
 * It never sends orders; execution asks it before and obeys the answer.
 */
import type { RiskConfig } from '../config/views';
import type { ClosedTradeOutcome } from './ConsecutiveLossTracker';
import type { StrategyRiskSessionService } from './StrategyRiskSessionService';
import {
  sizePosition,
  type PositionSizingInput,
  type PositionSizingResult,
} from './PositionSizing';

export type AdmissionReason =
  | 'position_already_open'
  | 'max_open_positions_reached'
  | 'max_trades_per_day_reached'
  | 'max_consecutive_losses_reached'
  | 'cooldown_active'
  | 'LIQUIDITY_DATA_NOT_FRESH'
  | 'liquidity_stress_block'
  | 'daily_loss_stop_reached';

export type AdmissionDecision =
  | { allowed: true; reason: 'risk_admission_allowed' }
  | { allowed: false; reason: AdmissionReason | string };

export interface AdmissionContext {
  symbolHasPosition: boolean;
  /** Open positions plus in-flight entries on OTHER symbols. */
  openPositions: number;
  maxOpenPositions: number;
  tradesToday: number;
  maxTradesPerDay: number;
  consecutiveLosses: number;
  maxConsecutiveLosses: number;
  /** Ledger halt reason (latched halt, ledger unavailable, settlement pending...). */
  haltReason?: string;
  timeSinceLastExitMs: number;
  minCooldownMs: number;
  liquidityFresh: boolean;
  liquidityStress: number;
  maxLiquidityStress: number;
  dailyPnlPct?: number;
  dailyLossStopPct: number;
}

export function evaluateAdmission(ctx: AdmissionContext): AdmissionDecision {
  const deny = (reason: AdmissionDecision['reason']): AdmissionDecision => ({
    allowed: false,
    reason,
  });
  if (ctx.haltReason) return deny(ctx.haltReason);
  if (!ctx.liquidityFresh) return deny('LIQUIDITY_DATA_NOT_FRESH');
  if (ctx.symbolHasPosition) return deny('position_already_open');
  if (ctx.openPositions >= ctx.maxOpenPositions) return deny('max_open_positions_reached');
  if (ctx.tradesToday >= ctx.maxTradesPerDay) return deny('max_trades_per_day_reached');
  if (ctx.consecutiveLosses >= ctx.maxConsecutiveLosses)
    return deny('max_consecutive_losses_reached');
  if (ctx.timeSinceLastExitMs < ctx.minCooldownMs) return deny('cooldown_active');
  if (!(ctx.liquidityStress <= ctx.maxLiquidityStress)) return deny('liquidity_stress_block');
  if (ctx.dailyPnlPct !== undefined && ctx.dailyPnlPct <= -Math.abs(ctx.dailyLossStopPct))
    return deny('daily_loss_stop_reached');
  return { allowed: true, reason: 'risk_admission_allowed' };
}

export type EntryReservation =
  | { acquired: true; release: () => void }
  | { acquired: false; reason: 'SYMBOL_BUSY' | 'max_open_positions_reached' };

export interface LiquidityReading {
  status: 'NO_DATA' | 'FRESH' | 'STALE';
  stress: number;
}

export interface RiskEngineDeps {
  limits: () => RiskConfig;
  session: StrategyRiskSessionService;
  /** Durable net-loss ledger; absent means LIVE entries are refused. */
  netLoss: () => { consecutiveLosses: number; blockedReason?: string } | undefined;
  readClosedOutcomes: () => Promise<ClosedTradeOutcome[]>;
  readLiquidity: (symbol: string, now: number) => LiquidityReading | null | undefined;
  /** Symbols whose persisted state holds an open (or recovering) position. */
  openPositionSymbols: () => string[];
  now?: () => number;
}

export class RiskEngine {
  private readonly pendingEntries = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: RiskEngineDeps) {
    this.now = deps.now ?? Date.now;
  }

  limits(): RiskConfig {
    return this.deps.limits();
  }

  /** Open positions plus in-flight entries, excluding `symbol` itself. */
  occupiedSlots(symbol?: string): number {
    const occupied = new Set([...this.deps.openPositionSymbols(), ...this.pendingEntries]);
    if (symbol) occupied.delete(symbol);
    return occupied.size;
  }

  /** Synchronous slot reservation taken before any await of an entry attempt. */
  reserveEntry(symbol: string): EntryReservation {
    if (this.pendingEntries.has(symbol)) return { acquired: false, reason: 'SYMBOL_BUSY' };
    if (this.occupiedSlots(symbol) >= this.limits().maxOpenPositions)
      return { acquired: false, reason: 'max_open_positions_reached' };
    this.pendingEntries.add(symbol);
    let released = false;
    return {
      acquired: true,
      release: () => {
        if (released) return;
        released = true;
        this.pendingEntries.delete(symbol);
      },
    };
  }

  /** Full admission for one entry attempt (reads account, outcomes and liquidity). */
  async assessEntry(input: {
    symbol: string;
    requestedAt: number;
    symbolHasPosition: boolean;
    /** Account equity now; seeds the day's start balance for the daily loss stop. */
    equity?: number;
  }): Promise<AdmissionDecision> {
    const limits = this.limits();
    const netLoss = this.deps.netLoss();
    if (!netLoss) return { allowed: false, reason: 'MICRO_NET_LOSS_LEDGER_UNAVAILABLE' };
    if (input.equity !== undefined && Number.isFinite(input.equity))
      this.deps.session.initializeDailyStartBalance(input.equity, input.requestedAt);
    const dailyPnlPct = await this.dailyPnlPct(input.requestedAt);
    this.deps.session.setDailyPnlPct(dailyPnlPct);
    const strategy = this.deps.session.strategySnapshot('MICRO_BURST', input.requestedAt);
    const liquidity = this.deps.readLiquidity(input.symbol, this.now());
    return evaluateAdmission({
      symbolHasPosition: input.symbolHasPosition,
      openPositions: this.occupiedSlots(input.symbol),
      maxOpenPositions: limits.maxOpenPositions,
      tradesToday: strategy.tradesToday,
      maxTradesPerDay: limits.maxTradesPerDay,
      consecutiveLosses: netLoss.consecutiveLosses,
      maxConsecutiveLosses: limits.maxConsecutiveLosses,
      haltReason: netLoss.blockedReason,
      timeSinceLastExitMs: this.deps.session.timeSinceLastExitMs('MICRO_BURST', input.requestedAt),
      minCooldownMs: limits.minCooldownMs,
      liquidityFresh: liquidity?.status === 'FRESH',
      liquidityStress: liquidity?.stress ?? Number.POSITIVE_INFINITY,
      maxLiquidityStress: limits.maxLiquidityStress,
      dailyPnlPct,
      dailyLossStopPct: limits.dailyLossStopPct,
    });
  }

  /** Risk-per-trade size and leverage for an entry, using the configured limits. */
  planPosition(
    input: Omit<
      PositionSizingInput,
      'perTradePct' | 'roundTripFeeFraction' | 'stopStressFraction' | 'maxLeverage'
    >,
  ): PositionSizingResult {
    const limits = this.limits();
    return sizePosition({
      ...input,
      perTradePct: limits.perTradePct,
      roundTripFeeFraction: limits.feeReserveBps / 10_000,
      stopStressFraction: limits.stopStressBps / 10_000,
      maxLeverage: limits.maxLeverage,
    });
  }

  private async dailyPnlPct(requestedAt: number): Promise<number | undefined> {
    const start = this.deps.session.snapshot().dailyStartBalance;
    if (!start || start <= 0) return undefined;
    const dayStart = Math.floor(requestedAt / 86_400_000) * 86_400_000;
    const outcomes = await this.deps.readClosedOutcomes();
    const pnl = outcomes.reduce((total, outcome) => {
      const closedAt = Date.parse(outcome.closedAt);
      return Number.isFinite(closedAt) && closedAt >= dayStart ? total + outcome.pnlUsdt : total;
    }, 0);
    return pnl / start;
  }
}
