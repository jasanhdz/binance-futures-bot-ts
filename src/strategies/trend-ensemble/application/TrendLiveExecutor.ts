/**
 * Real-order executor of the trend-ensemble book (`mode: live`, TESTNET only until the owner
 * lifts the gate after the shadow — docs/research/PROTOCOL.md stage 7).
 *
 * It never decides anything the paper book did not: each cycle takes the latest frozen
 * targets the shadow computed (`latestPaperDay`) and brings the exchange positions to
 * `weight × live_capital_usdt`:
 *
 *   1. reconcile every journaled order without a result (by clientOrderId) — nothing new is
 *      sent while an earlier send is ambiguous;
 *   2. once per symbol: ISOLATED margin + leverage;
 *   3. portfolio risk: book equity (capital + account PnL since the start), kill switch
 *      (drawdown from peak → flatten + halt until `risk:reset -- --trend`), daily loss stop
 *      (no increases until the next UTC day);
 *   4. plan (pure `planRebalance`: band, filters, reduce-only, flips, slicing), margin
 *      pre-check of the opening legs, reductions first, then openings, slice by slice with
 *      a pause; each order journaled BEFORE it is sent;
 *   5. re-read positions and re-plan (partial fills, EXPIRED) up to `maxRebalancePasses`;
 *   6. emergency reduce-only STOP_MARKET per position (k daily vols), liquidation distance,
 *      live-vs-paper tracking record.
 *
 * Cycles and the monitor share one exclusive lock: a cycle that arrives while the monitor
 * runs waits for it (never dropped, never overlapping); a monitor tick that arrives during a
 * cycle is skipped (`BUSY`; the cycle maintains the stops itself and the next tick follows).
 * Every cycle outcome is logged once (`trend_live_cycle_result`).
 *
 * Idempotent per cycle (a cycle = the paper decision day, or a test bucket on testnet): a
 * cycle is marked executed only when it ran to the end; an ambiguous send or a rate limit
 * stops the run and the scheduler retries, starting again from step 1. Catch-up after
 * downtime executes only the latest day's targets (positions are absolute, so the missed
 * days need no orders of their own).
 */
import { esPct, esSignedPct, esUsdt } from '../../../shared/spanishFormat';
import type {
  PortfolioAccountSnapshot,
  PortfolioOrderResult,
  PortfolioOrderSide,
  PortfolioPosition,
  PortfolioSymbolRules,
  PortfolioTradingPort,
} from '../../../exchange/Exchange';
import { nullIfUnknownOrder } from '../../../exchange/Exchange';
import { formatPrice } from '../../../exchange/format';
import type { Logger } from '../../../observability/Logger';
import { KeyedMutex } from '../../../shared/KeyedMutex';
import type { TrendLiveSettings } from '../../../config/views';
import { TREND_LIVE_MAINNET_REFUSAL } from '../../../config/schema';
import { DAY_MS } from '../domain/TrendBars';
import {
  bookEquity,
  emergencyStopTrigger,
  evaluatePortfolioRisk,
  liquidationDistance,
  marginSufficient,
  type PortfolioRiskView,
} from '../domain/TrendPortfolioRisk';
import {
  planRebalance,
  sliceQuantity,
  type PlannedLeg,
  type PlannerSymbolRules,
  type RebalancePlan,
} from '../domain/TrendRebalancePlanner';
import { isoDay } from './TrendMarketDataSource';
import type { TrendDayRecord } from './TrendPaperStore';
import { classifyOrderError, type OrderErrorKind } from './TrendOrderErrors';
import {
  TREND_LIVE_STATE_VERSION,
  TREND_STOP_PREFIX,
  type JournalLeg,
  type OrderOutcome,
  type TrendJournalRecord,
  type TrendLiveState,
  type TrendLiveStore,
  type TrendOrderIntent,
  type TrendOrderResult,
  type TrendTrackingRecord,
  nextSeq,
  pendingIntents,
  trendClientOrderId,
  trendStopClientId,
} from './TrendLiveStore';

export type TrendLiveStatus =
  | 'PROCESSED'
  | 'UP_TO_DATE'
  | 'NOT_READY'
  | 'HALTED'
  | 'DISABLED'
  | 'BUSY'
  | 'ERROR';

export interface TrendLiveRunResult {
  readonly status: TrendLiveStatus;
  readonly cycle?: string;
  readonly detail?: Record<string, unknown>;
}

export interface TrendLiveExecutorOptions {
  readonly port: PortfolioTradingPort;
  readonly store: TrendLiveStore;
  /** Latest processed day of the paper book (its targets are the live targets). */
  readonly latestPaperDay: () => TrendDayRecord | undefined;
  readonly symbols: readonly string[];
  readonly environment: 'testnet' | 'mainnet';
  readonly settings: TrendLiveSettings;
  /** Frozen no-trade band and gross cap of the candidate. */
  readonly rebalanceBand: number;
  readonly maxGrossLeverage: number;
  /** Daily volatility (fraction) of a symbol for the emergency stop; null = unknown. */
  readonly dailyVol: (symbol: string) => number | null;
  readonly logger: Logger;
  /** Informational messages (cycle summaries): the reports channel. */
  readonly notify?: (text: string) => Promise<void>;
  /** Risk events that need attention (loss stop, kill switch, emergency stop, liquidation
   * distance): the alerts channel. Falls back to `notify` when absent. */
  readonly alert?: (text: string) => Promise<void>;
  /** Local clock (journal ages). */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Lookups after an ambiguous send before giving the run up (default 3, 1 s apart). */
  readonly lookupAttempts?: number;
  readonly lookupDelayMs?: number;
}

type SendResult =
  | { kind: 'RESOLVED'; result: TrendOrderResult }
  | { kind: 'ERROR'; error: OrderErrorKind; result: TrendOrderResult }
  | { kind: 'AMBIGUOUS'; clientOrderId: string };

/** Single key of the book lock (cycle vs monitor). */
const BOOK_LOCK = 'book';
const TERMINAL = new Set(['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED']);
const ABORTING: ReadonlySet<OrderErrorKind> = new Set(['RATE_LIMITED', 'IP_BANNED']);

function compactDay(ms: number): string {
  return isoDay(ms).replace(/-/g, '');
}

export class TrendLiveExecutor {
  private state: TrendLiveState | undefined;
  private journalCache: TrendJournalRecord[];
  private disabledReason: string | undefined;
  private readonly lock = new KeyedMutex();
  private lastRun: { atMs: number; status: TrendLiveStatus; detail?: unknown } | undefined;
  private readonly rules = new Map<string, PortfolioSymbolRules>();
  private readonly liquidationAlerted = new Map<string, string>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: TrendLiveExecutorOptions) {
    // Defence in depth (schema + settings view already refuse it): fake money only.
    if (options.environment !== 'testnet') throw new Error(TREND_LIVE_MAINNET_REFUSAL);
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          const handle = setTimeout(resolve, ms);
          handle.unref?.();
        }));
    this.state = options.store.loadState();
    this.journalCache = options.store.journal();
    if (this.state && this.state.capitalUsdt !== options.settings.capitalUsdt)
      this.disable('STATE_INCOMPATIBLE_WITH_CONFIG', {
        problem: `live_capital_usdt ${this.state.capitalUsdt} != ${options.settings.capitalUsdt}`,
      });
  }

  // ── public ────────────────────────────────────────────────────────────────

  /** One rebalance cycle (idempotent): see the file header. */
  async runCycle(): Promise<TrendLiveRunResult> {
    const arrivedAt = this.now();
    // Waits for a monitor run in progress (T-1: a dropped cycle would wait a whole period).
    const release = await this.lock.acquire(BOOK_LOCK);
    const waitedForMonitorMs = this.now() - arrivedAt;
    try {
      if (this.disabledReason)
        return this.finish(
          { status: 'DISABLED', detail: { reason: this.disabledReason } },
          waitedForMonitorMs,
        );
      return this.finish(await this.cycle(), waitedForMonitorMs);
    } catch (error) {
      this.options.logger.error('trend_live_cycle_failed', { error: String(error) });
      return this.finish({ status: 'ERROR', detail: { error: String(error) } }, waitedForMonitorMs);
    } finally {
      release();
    }
  }

  /** Between cycles: kill switch, daily loss, emergency stops, liquidation distance. */
  async monitor(): Promise<TrendLiveStatus> {
    if (this.disabledReason) return 'DISABLED';
    // A cycle in progress already maintains the stops: skip this tick.
    const release = this.lock.tryAcquire(BOOK_LOCK);
    if (!release) return 'BUSY';
    try {
      const serverNow = await this.options.port.getServerTime();
      if (this.options.store.loadHalt().halted) {
        // A flatten interrupted by a crash or an error is finished here.
        const account = await this.readAccount();
        if (account.positions.some((p) => p.quantity !== 0))
          await this.flattenPositions(account, compactDay(serverNow), 'HALT_RESIDUAL');
        return 'HALTED';
      }
      this.applyHaltReset();
      if ((await this.reconcilePending()).unresolved.length) return 'NOT_READY';
      const account = await this.readAccount();
      if (!this.state) return 'UP_TO_DATE'; // nothing traded yet
      const risk = this.assessRisk(account, serverNow);
      if (risk.killSwitch) {
        await this.killSwitch(account, risk, compactDay(serverNow));
        return 'HALTED';
      }
      await this.maintainStops(account, compactDay(serverNow), false);
      this.checkLiquidation(account, serverNow);
      return 'UP_TO_DATE';
    } catch (error) {
      this.options.logger.error('trend_live_monitor_failed', { error: String(error) });
      return 'ERROR';
    } finally {
      release();
    }
  }

  snapshot(): Record<string, unknown> {
    const state = this.state;
    const halt = this.options.store.loadHalt();
    return {
      mode: 'live',
      environment: this.options.environment,
      capitalUsdt: this.options.settings.capitalUsdt,
      disabledReason: this.disabledReason ?? null,
      halted: halt.halted,
      haltReason: halt.halted ? (halt.reason ?? null) : null,
      lastRun: this.lastRun ?? null,
      lastExecutedCycle: state?.lastExecutedCycle ?? null,
      lastExecutedTargetDay: state?.lastExecutedTargetDay ?? null,
      lastCycleStatus: state?.lastCycleStatus ?? null,
      peakEquity: state?.peakEquity ?? null,
      pendingOrders: pendingIntents(this.journalCache).map((i) => i.clientOrderId),
      stops: state?.stops ?? {},
    };
  }

  // ── cycle ─────────────────────────────────────────────────────────────────

  /** Records and logs (once, at info) the outcome of a cycle. */
  private finish(result: TrendLiveRunResult, waitedForMonitorMs: number): TrendLiveRunResult {
    this.lastRun = { atMs: this.now(), status: result.status, detail: result.detail };
    this.options.logger.info('trend_live_cycle_result', {
      status: result.status,
      cycle: result.cycle ?? null,
      waitedForMonitorMs,
      ...(result.detail ? { detail: result.detail } : {}),
    });
    return result;
  }

  private disable(reason: string, detail: Record<string, unknown> = {}): void {
    this.disabledReason = reason;
    this.options.logger.error('trend_live_disabled', {
      reason,
      dir: this.options.store.dir,
      ...detail,
    });
  }

  private cycleOf(serverNow: number, paper: TrendDayRecord): { cycle: string; flip: boolean } {
    const every = this.options.settings.testRebalanceEveryMs;
    if (every > 0 && this.options.environment === 'testnet') {
      const bucket = Math.floor(serverNow / every);
      return {
        cycle: `T${bucket.toString(36)}`,
        flip: this.options.settings.testFlipTargetsEveryCycle && bucket % 2 === 1,
      };
    }
    return { cycle: compactDay(paper.dayOpenMs), flip: false };
  }

  private async cycle(): Promise<TrendLiveRunResult> {
    const { logger, settings, symbols, port } = this.options;
    const serverNow = await port.getServerTime();
    const halt = this.options.store.loadHalt();
    if (halt.halted) return { status: 'HALTED', detail: { reason: halt.reason ?? null } };
    this.applyHaltReset();

    const reconciled = await this.reconcilePending();
    if (reconciled.unresolved.length)
      return { status: 'NOT_READY', detail: { pendingOrders: reconciled.unresolved } };

    const paper = this.options.latestPaperDay();
    if (!paper) return { status: 'NOT_READY', detail: { reason: 'NO_PAPER_TARGETS' } };
    const { cycle, flip } = this.cycleOf(serverNow, paper);
    if (this.state?.lastExecutedCycle === cycle) return { status: 'UP_TO_DATE', cycle };
    const previousDay = this.state?.lastExecutedTargetDay;
    if (
      previousDay &&
      Date.parse(`${paper.day}T00:00:00Z`) - Date.parse(`${previousDay}T00:00:00Z`) > DAY_MS
    )
      logger.warn('trend_live_catch_up', {
        lastExecutedTargetDay: previousDay,
        executingTargetDay: paper.day,
        policy: 'only the latest targets are executed',
      });

    let account = await this.readAccount();
    if (account.positionMode !== 'ONE_WAY') {
      this.disable('HEDGE_MODE_UNSUPPORTED');
      return { status: 'DISABLED', detail: { reason: 'HEDGE_MODE_UNSUPPORTED' } };
    }
    const state = this.ensureState(account, paper);
    await this.setupSymbols();

    const risk = this.assessRisk(account, serverNow);
    if (risk.killSwitch) {
      await this.killSwitch(account, risk, cycle);
      return { status: 'HALTED', cycle, detail: { reason: 'MAX_DRAWDOWN' } };
    }

    const weights: Record<string, number> = {};
    for (const symbol of symbols) {
      const w = paper.targets.weights[symbol] ?? 0;
      weights[symbol] = flip ? -w : w;
    }
    await this.loadRules();

    let marginBlocked = false;
    let aborted: string | null = null;
    let firstPlan: RebalancePlan | undefined;
    for (let pass = 1; pass <= settings.maxRebalancePasses && !aborted; pass += 1) {
      const plan = await this.plan(account, weights, !risk.dailyLossStop && !marginBlocked);
      if (pass === 1) {
        firstPlan = plan;
        this.logPlan(cycle, paper, plan, risk, flip);
      }
      const legs = this.orderedLegs(plan);
      if (!legs.length) break;
      const openingNotional = legs
        .filter((l) => !l.leg.reduceOnly)
        .reduce((sum, l) => sum + l.leg.notional, 0);
      const margin = marginSufficient({
        openingNotional,
        leverage: settings.leverage,
        availableBalance: account.availableBalance,
      });
      let sendOpenings = true;
      if (openingNotional > 0 && !margin.sufficient) {
        sendOpenings = false;
        marginBlocked = true;
        logger.warn('trend_live_insufficient_balance', {
          cycle,
          requiredMargin: margin.required,
          availableBalance: account.availableBalance,
          openingNotional,
          action: 'reductions only this cycle',
        });
      }
      let sent = 0;
      for (const { symbol, leg } of legs) {
        if (aborted) break;
        if (!leg.reduceOnly && (!sendOpenings || marginBlocked)) continue;
        for (const [index, slice] of leg.slices.entries()) {
          const outcome = await this.send({
            cycle,
            symbol,
            leg: leg.kind,
            side: leg.side,
            quantity: slice,
            reduceOnly: leg.reduceOnly,
            referencePrice: leg.notional / leg.quantity,
          });
          sent += 1;
          if (outcome.kind === 'AMBIGUOUS') {
            aborted = 'AMBIGUOUS_ORDER';
            break;
          }
          if (outcome.kind === 'ERROR') {
            if (ABORTING.has(outcome.error)) {
              aborted = outcome.error;
              break;
            }
            if (outcome.error === 'MARGIN_INSUFFICIENT') {
              marginBlocked = true;
              logger.warn('trend_live_margin_insufficient', { cycle, symbol, leg: leg.kind });
              break;
            }
            if (outcome.error === 'MIN_NOTIONAL' || outcome.error === 'REDUCE_ONLY_REJECTED') break;
          }
          if (index < leg.slices.length - 1) await this.sleep(settings.sliceIntervalMs);
        }
      }
      account = await this.readAccount();
      if (!sent) break;
    }

    if (aborted) {
      this.saveState();
      logger.warn('trend_live_cycle_interrupted', { cycle, reason: aborted });
      return {
        status: aborted === 'AMBIGUOUS_ORDER' ? 'NOT_READY' : 'ERROR',
        cycle,
        detail: { reason: aborted },
      };
    }

    const residual = await this.plan(account, weights, !risk.dailyLossStop);
    const residualSymbols = residual.symbols.filter((s) => s.legs.length).map((s) => s.symbol);
    const status = residualSymbols.length ? 'INCOMPLETE' : 'COMPLETE';
    await this.maintainStops(account, cycle, true);
    this.checkLiquidation(account, serverNow);
    const tracking = this.track(cycle, paper, account, status, flip);

    state.lastExecutedCycle = cycle;
    state.lastExecutedTargetDay = paper.day;
    state.lastCycleStatus = status;
    this.saveState();
    (status === 'COMPLETE' ? logger.info : logger.warn).call(logger, 'trend_live_rebalanced', {
      cycle,
      targetDay: paper.day,
      status,
      residualSymbols,
      marginBlocked,
      dailyLossStop: risk.dailyLossStop,
      plannedOrders: firstPlan?.orderCount ?? 0,
      orders: tracking.orders,
      tradedNotional: tracking.tradedNotional,
      equity: tracking.liveEquity,
    });
    await this.notifyText(
      [
        `📈 Tendencia (live ${this.options.environment}) · ${paper.day} [${cycle}] · ` +
          (status === 'COMPLETE' ? 'completo' : 'incompleto'),
        `Capital ${esUsdt(tracking.liveEquity)} · total ${esSignedPct(tracking.liveReturnSinceStart)} ` +
          `sobre ${esUsdt(settings.capitalUsdt)} asignados` +
          (tracking.trackingDifference === null
            ? ''
            : ` · frente al papel ${esSignedPct(tracking.trackingDifference)}`),
        `Órdenes ${tracking.orders} · negociado ${esUsdt(tracking.tradedNotional)}` +
          (residualSymbols.length ? ` · pendiente ${residualSymbols.join(', ')}` : ''),
      ].join('\n'),
    );
    return { status: 'PROCESSED', cycle, detail: { status, residualSymbols } };
  }

  // ── state & risk ──────────────────────────────────────────────────────────

  private saveState(): void {
    if (!this.state) return;
    this.state.updatedAtMs = this.now();
    this.options.store.saveState(this.state);
  }

  private ensureState(account: PortfolioAccountSnapshot, paper: TrendDayRecord): TrendLiveState {
    if (this.state) return this.state;
    this.state = {
      version: TREND_LIVE_STATE_VERSION,
      strategy: 'TREND_ENSEMBLE_LIVE',
      environment: this.options.environment,
      capitalUsdt: this.options.settings.capitalUsdt,
      startedAtMs: this.now(),
      baselineAccountEquity: account.equity,
      paperEquityAtStart: paper.equity,
      peakEquity: this.options.settings.capitalUsdt,
      dayStart: null,
      lastExecutedCycle: null,
      lastExecutedTargetDay: null,
      lastCycleStatus: null,
      configuredSymbols: [],
      stops: {},
      stopSeq: 0,
      lastHaltResetAtMs: null,
      updatedAtMs: this.now(),
    };
    this.saveState();
    this.options.logger.info('trend_live_started', {
      environment: this.options.environment,
      capitalUsdt: this.options.settings.capitalUsdt,
      baselineAccountEquity: account.equity,
      paperEquityAtStart: paper.equity,
    });
    return this.state;
  }

  /** After `risk:reset -- --trend`: the peak restarts from the current equity. */
  private applyHaltReset(): void {
    const halt = this.options.store.loadHalt();
    if (!this.state || halt.halted || !halt.resetAtMs) return;
    if (halt.resetAtMs === this.state.lastHaltResetAtMs) return;
    this.state.lastHaltResetAtMs = halt.resetAtMs;
    this.state.peakEquity = 0;
    this.state.dayStart = null;
    this.saveState();
    this.options.logger.warn('trend_live_halt_reset_applied', {
      resetAtMs: halt.resetAtMs,
      reason: halt.resetReason ?? null,
      actor: halt.resetActor ?? null,
    });
  }

  private assessRisk(account: PortfolioAccountSnapshot, serverNow: number): PortfolioRiskView {
    const state = this.state!;
    const { settings, logger } = this.options;
    const equity = bookEquity(settings.capitalUsdt, state.baselineAccountEquity, account.equity);
    const day = isoDay(serverNow);
    if (state.dayStart?.day !== day) state.dayStart = { day, equity, lossStopLogged: false };
    const view = evaluatePortfolioRisk({
      equity,
      peakEquity: state.peakEquity,
      dayStartEquity: state.dayStart.equity,
      limits: {
        maxDrawdownPct: settings.maxDrawdownPct,
        dailyLossStopPct: settings.dailyLossStopPct,
      },
    });
    state.peakEquity = view.peakEquity;
    if (view.dailyLossStop && !state.dayStart.lossStopLogged) {
      state.dayStart.lossStopLogged = true;
      logger.warn('trend_live_daily_loss_stop', {
        day,
        equity,
        dayStartEquity: view.dayStartEquity,
        dailyReturn: view.dailyReturn,
        limit: settings.dailyLossStopPct,
        action: 'no position increases until the next UTC day',
      });
      void this.alertText(
        `⚠️ Tendencia live: stop de pérdida diaria (${esSignedPct(view.dailyReturn)} hoy); no se aumentan posiciones hasta el próximo día UTC`,
      );
    }
    this.saveState();
    return view;
  }

  private async killSwitch(
    account: PortfolioAccountSnapshot,
    risk: PortfolioRiskView,
    cycle: string,
  ): Promise<void> {
    const detail = {
      equity: risk.equity,
      peakEquity: risk.peakEquity,
      drawdown: risk.drawdown,
      limit: this.options.settings.maxDrawdownPct,
    };
    // Latch first: a crash mid-flatten must never resume trading.
    this.options.store.saveHalt({ halted: true, reason: 'MAX_DRAWDOWN', atMs: this.now(), detail });
    this.options.logger.error('trend_live_kill_switch', { cycle, ...detail });
    await this.flattenPositions(account, cycle, 'MAX_DRAWDOWN');
    await this.alertText(
      `🛑 Tendencia live: kill switch por drawdown ${esPct(Math.abs(risk.drawdown))} (límite ${esPct(this.options.settings.maxDrawdownPct, 1)}). Cartera cerrada y DETENIDA hasta \`npm run risk:reset -- --trend\`.`,
    );
  }

  private async flattenPositions(
    account: PortfolioAccountSnapshot,
    cycle: string,
    reason: string,
  ): Promise<void> {
    const { port, logger, settings } = this.options;
    await this.loadRules();
    for (const symbol of this.options.symbols) {
      try {
        for (const stop of await port.listPortfolioStops(symbol, TREND_STOP_PREFIX))
          await port.cancelPortfolioStop(symbol, stop.algoId);
      } catch (error) {
        logger.error('trend_live_stop_cancel_failed', { symbol, error: String(error) });
      }
      if (this.state) delete this.state.stops[symbol];
    }
    for (const position of account.positions) {
      if (position.quantity === 0) continue;
      const rules = this.plannerRules(position.symbol);
      const side: PortfolioOrderSide = position.quantity > 0 ? 'SELL' : 'BUY';
      for (const slice of sliceQuantity(
        Math.abs(position.quantity),
        position.markPrice,
        rules,
        settings.maxOrderNotionalUsdt,
        true,
      )) {
        const outcome = await this.send({
          cycle,
          symbol: position.symbol,
          leg: 'KILL',
          side,
          quantity: slice,
          reduceOnly: true,
          referencePrice: position.markPrice,
        });
        if (outcome.kind !== 'RESOLVED') break;
      }
    }
    this.saveState();
    const after = await this.readAccount();
    const residual = after.positions.filter((p) => p.quantity !== 0).map((p) => p.symbol);
    (residual.length ? logger.error : logger.warn).call(logger, 'trend_live_flattened', {
      reason,
      residual,
    });
  }

  // ── planning ──────────────────────────────────────────────────────────────

  private async setupSymbols(): Promise<void> {
    const state = this.state!;
    const { port, settings, logger, symbols } = this.options;
    for (const symbol of symbols) {
      if (state.configuredSymbols.includes(symbol)) continue;
      await port.ensureMarginType(symbol, 'ISOLATED');
      await port.setLeverage(symbol, settings.leverage);
      state.configuredSymbols.push(symbol);
      this.saveState();
      logger.info('trend_live_symbol_configured', {
        symbol,
        marginType: 'ISOLATED',
        leverage: settings.leverage,
      });
    }
  }

  private async loadRules(): Promise<void> {
    for (const symbol of this.options.symbols)
      if (!this.rules.has(symbol))
        this.rules.set(symbol, await this.options.port.readPortfolioSymbolRules(symbol));
  }

  private plannerRules(symbol: string): PlannerSymbolRules {
    const rules = this.rules.get(symbol);
    if (!rules) throw new Error(`TREND_RULES_MISSING:${symbol}`);
    return {
      stepSize: rules.stepSize,
      minQty: rules.minQty,
      maxQty: rules.maxQty,
      minNotional: rules.minNotional,
    };
  }

  private async plan(
    account: PortfolioAccountSnapshot,
    weights: Readonly<Record<string, number>>,
    allowIncreases: boolean,
  ): Promise<RebalancePlan> {
    const { settings, symbols } = this.options;
    const positions = new Map(account.positions.map((p) => [p.symbol, p]));
    const inputs = [];
    for (const symbol of symbols) {
      let price = Number.NaN;
      try {
        const { bid, ask } = await this.options.port.readBookTop(symbol);
        price = (bid + ask) / 2;
      } catch (error) {
        this.options.logger.warn('trend_live_book_unavailable', { symbol, error: String(error) });
      }
      if (!(price > 0)) price = positions.get(symbol)?.markPrice ?? Number.NaN;
      inputs.push({
        symbol,
        targetWeight: weights[symbol] ?? 0,
        currentQuantity: positions.get(symbol)?.quantity ?? 0,
        price,
        rules: this.plannerRules(symbol),
      });
    }
    return planRebalance({
      capitalUsdt: settings.capitalUsdt,
      rebalanceBand: this.options.rebalanceBand,
      maxGrossLeverage: this.options.maxGrossLeverage,
      maxSymbolWeight: settings.maxSymbolWeight,
      maxOrderNotionalUsdt: settings.maxOrderNotionalUsdt,
      symbols: inputs,
      allowIncreases,
    });
  }

  /** Reductions/closes of every symbol first (they free margin), then openings. */
  private orderedLegs(plan: RebalancePlan): { symbol: string; leg: PlannedLeg }[] {
    const all = plan.symbols.flatMap((s) => s.legs.map((leg) => ({ symbol: s.symbol, leg })));
    return [...all.filter((l) => l.leg.reduceOnly), ...all.filter((l) => !l.leg.reduceOnly)];
  }

  private logPlan(
    cycle: string,
    paper: TrendDayRecord,
    plan: RebalancePlan,
    risk: PortfolioRiskView,
    flip: boolean,
  ): void {
    this.options.logger.info('trend_live_plan', {
      cycle,
      targetDay: paper.day,
      testFlipped: flip,
      equity: risk.equity,
      drawdown: risk.drawdown,
      dailyLossStop: risk.dailyLossStop,
      targetGross: plan.targetGross,
      plannedGross: plan.plannedGross,
      grossScale: plan.grossScale,
      clippedSymbols: plan.clippedSymbols,
      orderCount: plan.orderCount,
      symbols: plan.symbols.map((s) => ({
        symbol: s.symbol,
        action: s.action,
        skipped: s.skipped,
        targetWeight: s.targetWeight,
        currentQuantity: s.currentQuantity,
        plannedQuantity: s.plannedQuantity,
        legs: s.legs.map((l) => ({ kind: l.kind, side: l.side, slices: l.slices })),
      })),
    });
    if (plan.clippedSymbols.length || plan.grossScale !== 1)
      this.options.logger.warn('trend_live_targets_capped', {
        cycle,
        clippedSymbols: plan.clippedSymbols,
        grossScale: plan.grossScale,
      });
  }

  // ── orders ────────────────────────────────────────────────────────────────

  private append(record: TrendJournalRecord): void {
    this.options.store.append(record);
    this.journalCache.push(record);
  }

  private async readAccount(): Promise<PortfolioAccountSnapshot> {
    return this.options.port.readPortfolioAccount(this.options.symbols);
  }

  private async send(input: {
    cycle: string;
    symbol: string;
    leg: JournalLeg;
    side: PortfolioOrderSide;
    quantity: number;
    reduceOnly: boolean;
    referencePrice: number;
  }): Promise<SendResult> {
    const { port, settings, logger } = this.options;
    const seq = nextSeq(this.journalCache, input.cycle, input.symbol);
    const clientOrderId = trendClientOrderId(input.cycle, input.symbol, input.leg, seq);
    let price: number | undefined;
    const limit = settings.orderType === 'limit_ioc' && input.leg !== 'KILL';
    if (limit) {
      const { bid, ask } = await port.readBookTop(input.symbol);
      const mid = (bid + ask) / 2;
      const bps = settings.limitIocMaxBps / 10_000;
      const raw = input.side === 'BUY' ? mid * (1 + bps) : mid * (1 - bps);
      price = Number(formatPrice(raw, this.rules.get(input.symbol)?.tickSize ?? '0.0001'));
    }
    const intent: TrendOrderIntent = {
      type: 'INTENT',
      cycle: input.cycle,
      symbol: input.symbol,
      leg: input.leg,
      seq,
      clientOrderId,
      side: input.side,
      quantity: input.quantity,
      reduceOnly: input.reduceOnly,
      orderType: limit ? 'LIMIT_IOC' : 'MARKET',
      ...(price !== undefined ? { price } : {}),
      referencePrice: input.referencePrice,
      sentAtMs: this.now(),
    };
    // Journal BEFORE the send: a crash after this line is reconciled by clientOrderId.
    this.append(intent);
    try {
      const response = await port.submitPortfolioOrderOnce({
        symbol: input.symbol,
        side: input.side,
        quantity: input.quantity,
        reduceOnly: input.reduceOnly,
        type: intent.orderType,
        ...(price !== undefined ? { price } : {}),
        clientOrderId,
      });
      const final = TERMINAL.has(response.status)
        ? response
        : await this.lookupUntilTerminal(input.symbol, clientOrderId);
      if (!final) return { kind: 'AMBIGUOUS', clientOrderId };
      return { kind: 'RESOLVED', result: this.resolve(intent, final, 'RESPONSE') };
    } catch (error) {
      const kind = classifyOrderError(error);
      if (kind !== 'AMBIGUOUS') {
        const result: TrendOrderResult = {
          type: 'RESULT',
          clientOrderId,
          symbol: input.symbol,
          outcome: 'REJECTED',
          status: null,
          orderId: null,
          executedQty: 0,
          avgPrice: 0,
          errorCode:
            (error as { code?: number | string })?.code ??
            (error as { status?: number })?.status ??
            null,
          via: 'ERROR',
          resolvedAtMs: this.now(),
        };
        this.append(result);
        logger.warn('trend_live_order_rejected', {
          clientOrderId,
          symbol: input.symbol,
          leg: input.leg,
          kind,
          error: String(error),
        });
        return { kind: 'ERROR', error: kind, result };
      }
      logger.warn('trend_live_order_ambiguous', {
        clientOrderId,
        symbol: input.symbol,
        error: String(error),
      });
      const found = await this.lookupUntilTerminal(input.symbol, clientOrderId);
      if (!found) return { kind: 'AMBIGUOUS', clientOrderId };
      return { kind: 'RESOLVED', result: this.resolve(intent, found, 'LOOKUP') };
    }
  }

  /** Exact lookups after an ambiguous send; null when still unknown or not terminal. */
  private async lookupUntilTerminal(
    symbol: string,
    clientOrderId: string,
  ): Promise<PortfolioOrderResult | null> {
    const attempts = this.options.lookupAttempts ?? 3;
    for (let i = 0; i < attempts; i += 1) {
      await this.sleep(this.options.lookupDelayMs ?? 1_000);
      try {
        const order = await nullIfUnknownOrder(
          this.options.port.readPortfolioOrder(symbol, clientOrderId),
        );
        if (order && TERMINAL.has(order.status)) return order;
      } catch (error) {
        this.options.logger.warn('trend_live_order_lookup_failed', {
          clientOrderId,
          error: String(error),
        });
      }
    }
    return null;
  }

  private resolve(
    intent: TrendOrderIntent,
    order: PortfolioOrderResult,
    via: TrendOrderResult['via'],
  ): TrendOrderResult {
    const outcome: OrderOutcome =
      order.status === 'FILLED'
        ? 'FILLED'
        : order.status === 'REJECTED'
          ? 'REJECTED'
          : order.executedQty > 0
            ? 'PARTIAL'
            : 'EXPIRED';
    const result: TrendOrderResult = {
      type: 'RESULT',
      clientOrderId: intent.clientOrderId,
      symbol: intent.symbol,
      outcome,
      status: order.status,
      orderId: order.orderId,
      executedQty: order.executedQty,
      avgPrice: order.avgPrice,
      errorCode: null,
      via,
      resolvedAtMs: this.now(),
    };
    this.append(result);
    (outcome === 'FILLED' ? this.options.logger.info : this.options.logger.warn).call(
      this.options.logger,
      'trend_live_order',
      {
        clientOrderId: intent.clientOrderId,
        symbol: intent.symbol,
        leg: intent.leg,
        side: intent.side,
        reduceOnly: intent.reduceOnly,
        quantity: intent.quantity,
        executedQty: order.executedQty,
        avgPrice: order.avgPrice,
        referencePrice: intent.referencePrice,
        status: order.status,
        outcome,
        via,
      },
    );
    return result;
  }

  /** Resolves journaled intents without a result. Unresolved ones block new sends. */
  private async reconcilePending(): Promise<{ unresolved: string[] }> {
    const unresolved: string[] = [];
    for (const intent of pendingIntents(this.journalCache)) {
      let order: PortfolioOrderResult | null;
      try {
        order = await nullIfUnknownOrder(
          this.options.port.readPortfolioOrder(intent.symbol, intent.clientOrderId),
        );
      } catch (error) {
        this.options.logger.warn('trend_live_order_lookup_failed', {
          clientOrderId: intent.clientOrderId,
          error: String(error),
        });
        unresolved.push(intent.clientOrderId);
        continue;
      }
      if (order && TERMINAL.has(order.status)) {
        this.resolve(intent, order, 'LOOKUP');
        continue;
      }
      if (!order && this.now() - intent.sentAtMs >= this.options.settings.unknownOrderGraceMs) {
        this.append({
          type: 'RESULT',
          clientOrderId: intent.clientOrderId,
          symbol: intent.symbol,
          outcome: 'NOT_ACCEPTED',
          status: null,
          orderId: null,
          executedQty: 0,
          avgPrice: 0,
          errorCode: -2013,
          via: 'UNKNOWN_AFTER_GRACE',
          resolvedAtMs: this.now(),
        });
        this.options.logger.warn('trend_live_order_never_accepted', {
          clientOrderId: intent.clientOrderId,
          symbol: intent.symbol,
          ageMs: this.now() - intent.sentAtMs,
        });
        continue;
      }
      unresolved.push(intent.clientOrderId);
    }
    if (unresolved.length)
      this.options.logger.warn('trend_live_orders_unresolved', { clientOrderIds: unresolved });
    return { unresolved };
  }

  // ── protection ────────────────────────────────────────────────────────────

  /**
   * One reduce-only STOP_MARKET per position at `emergencyStopVolMultiple` daily vols from
   * the mark. `refresh` (after a rebalance) re-places every stop at the new distance; the
   * monitor only repairs missing or stale ones. A new stop is placed before the old one is
   * cancelled, so a position is never left without one.
   */
  private async maintainStops(
    account: PortfolioAccountSnapshot,
    cycle: string,
    refresh: boolean,
  ): Promise<void> {
    const { port, settings, logger } = this.options;
    const state = this.state;
    if (!state) return;
    await this.loadRules();
    for (const position of account.positions) {
      const { symbol } = position;
      const known = state.stops[symbol];
      if (known) {
        try {
          const st = await nullIfUnknownOrder(port.readPortfolioStop(symbol, known.clientOrderId));
          if (st && (st.status === 'TRIGGERED' || st.status === 'FINISHED')) {
            logger.error('trend_live_emergency_stop_triggered', {
              symbol,
              clientOrderId: known.clientOrderId,
              triggerPrice: known.triggerPrice,
              quantity: known.quantity,
              positionNow: position.quantity,
            });
            await this.alertText(
              `🚨 Tendencia live: stop de emergencia EJECUTADO en ${symbol} a ${known.triggerPrice}. Posición ahora ${position.quantity}; el próximo rebalanceo la vuelve a planificar.`,
            );
            delete state.stops[symbol];
          } else if (!st || st.status === 'CANCELED' || st.status === 'EXPIRED') {
            delete state.stops[symbol];
          }
        } catch (error) {
          logger.warn('trend_live_stop_read_failed', { symbol, error: String(error) });
        }
      }
      let working;
      try {
        working = await port.listPortfolioStops(symbol, TREND_STOP_PREFIX);
      } catch (error) {
        logger.warn('trend_live_stop_list_failed', { symbol, error: String(error) });
        continue;
      }
      const q = position.quantity;
      let keep: string | undefined = state.stops[symbol]?.clientOrderId;
      if (q !== 0 && settings.emergencyStopVolMultiple > 0) {
        const side: PortfolioOrderSide = q > 0 ? 'SELL' : 'BUY';
        const current = working.find((s) => s.clientOrderId === keep);
        const stale = !current || current.quantity !== Math.abs(q) || current.side !== side;
        if (refresh || stale) {
          const placed = await this.placeStop(position, side, cycle);
          if (placed) keep = placed;
        }
      } else {
        keep = undefined;
        delete state.stops[symbol];
      }
      for (const stop of working) {
        if (stop.clientOrderId === keep) continue;
        try {
          await port.cancelPortfolioStop(symbol, stop.algoId);
          logger.info('trend_live_emergency_stop_cancelled', {
            symbol,
            clientOrderId: stop.clientOrderId,
          });
        } catch (error) {
          logger.warn('trend_live_stop_cancel_failed', { symbol, error: String(error) });
        }
      }
    }
    this.saveState();
  }

  private async placeStop(
    position: PortfolioPosition,
    side: PortfolioOrderSide,
    cycle: string,
  ): Promise<string | undefined> {
    const { port, settings, logger } = this.options;
    const state = this.state!;
    const { symbol } = position;
    const dailyVol = this.options.dailyVol(symbol);
    const trigger = emergencyStopTrigger({
      quantity: position.quantity,
      markPrice: position.markPrice,
      dailyVol,
      multiple: settings.emergencyStopVolMultiple,
    });
    if (trigger === null) {
      logger.warn('trend_live_emergency_stop_unavailable', { symbol, dailyVol });
      return undefined;
    }
    const triggerPrice = Number(formatPrice(trigger, this.rules.get(symbol)?.tickSize ?? '0.0001'));
    const liq = position.liquidationPrice;
    if (liq !== null && (position.quantity > 0 ? triggerPrice <= liq : triggerPrice >= liq))
      logger.warn('trend_live_stop_beyond_liquidation', {
        symbol,
        triggerPrice,
        liquidationPrice: liq,
      });
    state.stopSeq += 1;
    this.saveState();
    const clientOrderId = trendStopClientId(cycle, symbol, state.stopSeq);
    try {
      const placed = await port.placePortfolioStopOnce({
        symbol,
        side,
        quantity: Math.abs(position.quantity),
        triggerPrice,
        clientOrderId,
      });
      state.stops[symbol] = {
        clientOrderId,
        algoId: placed.algoId,
        triggerPrice,
        quantity: Math.abs(position.quantity),
        side,
        placedAtMs: this.now(),
      };
      logger.info('trend_live_emergency_stop_placed', {
        symbol,
        clientOrderId,
        triggerPrice,
        quantity: Math.abs(position.quantity),
        markPrice: position.markPrice,
        dailyVol,
        multiple: settings.emergencyStopVolMultiple,
      });
      return clientOrderId;
    } catch (error) {
      logger.error('trend_live_emergency_stop_failed', {
        symbol,
        clientOrderId,
        triggerPrice,
        error: String(error),
      });
      return undefined;
    }
  }

  private checkLiquidation(account: PortfolioAccountSnapshot, serverNow: number): void {
    const day = isoDay(serverNow);
    for (const position of account.positions) {
      if (position.quantity === 0) continue;
      const distance = liquidationDistance(position.markPrice, position.liquidationPrice);
      if (distance === null || distance >= this.options.settings.minLiquidationDistancePct)
        continue;
      this.options.logger.error('trend_live_liquidation_too_close', {
        symbol: position.symbol,
        markPrice: position.markPrice,
        liquidationPrice: position.liquidationPrice,
        distance,
        limit: this.options.settings.minLiquidationDistancePct,
      });
      if (this.liquidationAlerted.get(position.symbol) !== day) {
        this.liquidationAlerted.set(position.symbol, day);
        void this.alertText(
          `⚠️ Tendencia live ${position.symbol}: liquidación a ${esPct(distance, 1)} (mínimo ${esPct(this.options.settings.minLiquidationDistancePct, 0)})`,
        );
      }
    }
  }

  // ── tracking ──────────────────────────────────────────────────────────────

  private track(
    cycle: string,
    paper: TrendDayRecord,
    account: PortfolioAccountSnapshot,
    status: string,
    flip: boolean,
  ): TrendTrackingRecord {
    const state = this.state!;
    const capital = this.options.settings.capitalUsdt;
    const liveEquity = bookEquity(capital, state.baselineAccountEquity, account.equity);
    const intents = new Map(
      this.journalCache
        .filter((r): r is TrendOrderIntent => r.type === 'INTENT' && r.cycle === cycle)
        .map((r) => [r.clientOrderId, r]),
    );
    const results = this.journalCache.filter(
      (r): r is TrendOrderResult => r.type === 'RESULT' && intents.has(r.clientOrderId),
    );
    const symbols: TrendTrackingRecord['symbols'] = {};
    let tradedNotional = 0;
    for (const position of account.positions) {
      const { symbol } = position;
      const paperPrice = paper.execution.prices[symbol] ?? null;
      const paperQty = paper.positionsAfter[symbol] ?? 0;
      let qty = 0;
      let quote = 0;
      let signedCost = 0;
      let reference = 0;
      for (const r of results) {
        if (r.symbol !== symbol || !(r.executedQty > 0) || !(r.avgPrice > 0)) continue;
        const intent = intents.get(r.clientOrderId)!;
        const sign = intent.side === 'BUY' ? 1 : -1;
        qty += r.executedQty;
        quote += r.executedQty * r.avgPrice;
        if (paperPrice) {
          signedCost += sign * r.executedQty * (r.avgPrice - paperPrice);
          reference += r.executedQty * paperPrice;
        }
      }
      tradedNotional += quote;
      symbols[symbol] = {
        targetWeight: (flip ? -1 : 1) * (paper.targets.weights[symbol] ?? 0),
        liveWeight: (position.quantity * position.markPrice) / capital,
        paperWeight:
          paperPrice && paper.execution.equityAtOpen > 0
            ? (paperQty * paperPrice) / paper.execution.equityAtOpen
            : null,
        liveAvgFillPrice: qty > 0 ? quote / qty : null,
        paperPrice,
        fillVsPaperBps: reference > 0 ? (signedCost / reference) * 10_000 : null,
        executedQty: qty,
      };
    }
    const paperReturn =
      state.paperEquityAtStart && state.paperEquityAtStart > 0
        ? paper.equity / state.paperEquityAtStart - 1
        : null;
    const liveReturn = liveEquity / capital - 1;
    const record: TrendTrackingRecord = {
      cycle,
      targetDay: paper.day,
      status,
      atMs: this.now(),
      liveEquity,
      liveReturnSinceStart: liveReturn,
      paperEquity: paper.equity,
      paperReturnSinceLiveStart: paperReturn,
      trackingDifference: paperReturn === null || flip ? null : liveReturn - paperReturn,
      symbols,
      orders: results.length,
      tradedNotional,
    };
    this.options.store.appendTracking(record);
    this.options.logger.info('trend_ensemble_live_tracking', { ...record, testFlipped: flip });
    return record;
  }

  private async notifyText(text: string): Promise<void> {
    await this.deliver(this.options.notify, text);
  }

  private async alertText(text: string): Promise<void> {
    await this.deliver(this.options.alert ?? this.options.notify, text);
  }

  private async deliver(
    send: ((text: string) => Promise<void>) | undefined,
    text: string,
  ): Promise<void> {
    if (!send) return;
    try {
      await send(text);
    } catch (error) {
      this.options.logger.warn('trend_live_notify_failed', { error: String(error) });
    }
  }
}
