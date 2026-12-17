/**
 * Shadow (paper) executor of a frozen daily portfolio strategy (trend-ensemble `ens-1d-LS`,
 * funding-xs `xs-7d-r1d`). Never sends orders: it only reads public market data through
 * `HistoricalMarketDataPort` and keeps a paper portfolio.
 *
 * Each call to `runDue` processes every daily close not processed yet, in order:
 *
 *   for each day X (decision at the close of X, 00:00 UTC of X+1):
 *     1. settle X  — funding events in (open_X, close_X] on the quantity held during X,
 *                    priced at close_X; mark to market at close_X → equity of day X;
 *     2. decide    — frozen targets from the daily bars (and, when the strategy needs it,
 *                    the funding events published) up to the close of X;
 *     3. execute   — fill at the open of X+1 with fees + slippage and the no-trade band.
 *
 * That is the research backtester's timeline exactly (`research/backtest/engine.ts`), so
 * the equity curve can be compared day by day. The open of X+1 is the panel's open when
 * X+1 is already a final day (catch-up after downtime), otherwise the open of the first
 * 1h kline of X+1, read right after the close (recorded with its timestamp).
 *
 * Idempotent per day: a day is committed (journal, then state) only after it is fully
 * computed, and `lastProcessedDayMs` never moves backwards. A day whose data is not
 * published yet (missing hour of the close, next open, or the 00:00 funding event) is
 * retried later; after `dataGraceMs` past the close the missing values follow research's
 * forward-fill rule and a warning is logged. Log events are `<name>_*` (e.g.
 * `trend_ensemble_rebalanced`, `funding_xs_rebalanced`).
 */
import type { HistoricalMarketDataPort } from '../../../market-data/MarketData';
import type { Logger } from '../../../observability/Logger';
import type {
  FundingSeries,
  PortfolioHistory,
  PortfolioStrategy,
  PortfolioStrategyId,
} from '../../PortfolioStrategy';
import { type Bar, DAY_MS, buildPanel } from '../domain/DailyBars';
import { type FundingEvent, emptyPaperBook, executeAtOpen, settleBar } from '../domain/PaperBook';
import type { CostConfig } from '../domain/PortfolioCosts';
import {
  type PortfolioSummaryKind,
  formatPortfolioDailySummary,
  formatSymbolWeights,
} from '../../../notifications/PortfolioSummaryMessage';
import { type PublicDailyMarketDataSource, isoDay } from './PublicDailyMarketDataSource';
import {
  type ExecutionPriceSource,
  PAPER_STATE_VERSION,
  type PaperDayRecord,
  type PaperPortfolioState,
  type PaperPortfolioStore,
} from './PaperPortfolioStore';

export const DEFAULT_DATA_GRACE_MS = 6 * 3_600_000;

export type PaperRunStatus = 'PROCESSED' | 'UP_TO_DATE' | 'NOT_READY' | 'DISABLED' | 'BUSY';

export interface PaperRunResult {
  readonly status: PaperRunStatus;
  readonly processedDays: readonly string[];
  readonly detail?: Record<string, unknown>;
}

/** The frozen candidate a paper portfolio runs (identity, costs and no-trade band). */
export interface PaperCandidate {
  readonly id: string;
  readonly costs: Pick<
    CostConfig,
    'takerFeeBps' | 'slippageBps' | 'takerFeeBpsBySymbol' | 'fundingMultiplier'
  >;
  readonly rebalanceBand: number;
}

export interface DailyPaperPortfolioOptions {
  /** Snake-case name: log event prefix (`trend_ensemble`, `funding_xs`). */
  readonly name: string;
  /** Title of the daily summary (`📈 Tendencia`, `💱 Funding`). */
  readonly summaryKind: PortfolioSummaryKind;
  readonly strategyId: PortfolioStrategyId;
  readonly candidate: PaperCandidate;
  readonly strategy: Pick<PortfolioStrategy, 'definitionHash' | 'computeTargetSeries'>;
  readonly source: PublicDailyMarketDataSource;
  readonly store: PaperPortfolioStore;
  readonly clock: Pick<HistoricalMarketDataPort, 'getServerTime'>;
  readonly symbols: readonly string[];
  readonly paperEquityUsdt: number;
  readonly rebalanceDelayMs: number;
  readonly logger: Logger;
  /**
   * The strategy reads funding (trailing windows): funding is cached from this long before
   * the first decision day and handed to the strategy with the bars. 0 / absent = bars only.
   */
  readonly fundingHistoryMs?: number;
  /** Daily summary sender (Telegram); absent = log only. */
  readonly notify?: (text: string) => Promise<void>;
  readonly dataGraceMs?: number;
  readonly now?: () => number;
}

export class DailyPaperPortfolio {
  private state: PaperPortfolioState | undefined;
  private disabledReason: string | undefined;
  private running = false;
  private lastRun: { atMs: number; status: PaperRunStatus; detail?: unknown } | undefined;
  private lastTargets: Record<string, number> | undefined;
  private readonly candidate: PaperCandidate;
  private readonly now: () => number;

  constructor(private readonly options: DailyPaperPortfolioOptions) {
    this.candidate = options.candidate;
    this.now = options.now ?? Date.now;
    try {
      this.state = options.store.loadState();
    } catch (error) {
      this.disable('STATE_UNREADABLE', { error: String(error) });
    }
    if (this.state) this.checkCompatible(this.state);
    if (this.state) {
      const days = options.store.loadDays(this.state);
      this.lastTargets = days[days.length - 1]?.targets.weights;
    }
  }

  private disable(reason: string, detail: Record<string, unknown> = {}): void {
    this.disabledReason = reason;
    this.options.logger.error(`${this.options.name}_disabled`, {
      reason,
      dir: this.options.store.dir,
      ...detail,
    });
  }

  private checkCompatible(state: PaperPortfolioState): void {
    const problems: string[] = [];
    if (state.strategy !== this.options.strategyId)
      problems.push(`strategy ${state.strategy} != ${this.options.strategyId}`);
    if (state.definitionHash !== this.options.strategy.definitionHash)
      problems.push(
        `definitionHash ${state.definitionHash} != ${this.options.strategy.definitionHash}`,
      );
    if (state.symbols.join(',') !== this.options.symbols.join(','))
      problems.push(`symbols ${state.symbols.join(',')} != ${this.options.symbols.join(',')}`);
    if (state.paperEquityUsdt !== this.options.paperEquityUsdt)
      problems.push(
        `paper_equity_usdt ${state.paperEquityUsdt} != ${this.options.paperEquityUsdt}`,
      );
    // A different portfolio needs a new state directory: never mix two books in one curve.
    if (problems.length) this.disable('STATE_INCOMPATIBLE_WITH_CONFIG', { problems });
  }

  /** Shutdown: aborts a data sync in progress (nothing half-processed is committed). */
  cancel(): void {
    this.options.source.cancel();
  }

  /** Processes every due daily close (catch-up included). Never throws on missing data. */
  async runDue(): Promise<PaperRunResult> {
    if (this.disabledReason)
      return this.finish({
        status: 'DISABLED',
        processedDays: [],
        detail: { reason: this.disabledReason },
      });
    if (this.running) return { status: 'BUSY', processedDays: [] };
    this.running = true;
    try {
      return this.finish(await this.process());
    } finally {
      this.running = false;
    }
  }

  private finish(result: PaperRunResult): PaperRunResult {
    this.lastRun = { atMs: this.now(), status: result.status, detail: result.detail };
    return result;
  }

  private async process(): Promise<PaperRunResult> {
    const { source, symbols, logger } = this.options;
    const serverNow = await this.options.clock.getServerTime();
    const decisionDay =
      Math.floor((serverNow - this.options.rebalanceDelayMs) / DAY_MS) * DAY_MS - DAY_MS;
    const state = this.state;
    if (state && state.lastProcessedDayMs >= decisionDay)
      return { status: 'UP_TO_DATE', processedDays: [] };
    const firstDay = state?.firstDecisionDayMs ?? decisionDay;
    const fromDay = state ? state.lastProcessedDayMs + DAY_MS : decisionDay;
    const closeD = decisionDay + DAY_MS;

    const fundingHistoryMs = this.options.fundingHistoryMs ?? 0;
    await source.syncBars();
    await source.syncFunding(firstDay - fundingHistoryMs);

    const graceExpired = serverNow >= closeD + (this.options.dataGraceMs ?? DEFAULT_DATA_GRACE_MS);
    const listed = symbols.filter((symbol) => source.hasHistory(symbol));
    const lagging = {
      bars: listed.filter((symbol) => source.barsThroughMs(symbol) < closeD),
      nextOpen: listed.filter((symbol) => !source.nextOpen(symbol, closeD)),
      funding: listed.filter((symbol) => (source.lastFundingTimeMs(symbol) ?? -Infinity) < closeD),
    };
    const anyLagging = lagging.bars.length + lagging.nextOpen.length + lagging.funding.length > 0;
    if (anyLagging && !graceExpired) {
      logger.info(`${this.options.name}_data_not_ready`, { day: isoDay(decisionDay), ...lagging });
      return {
        status: 'NOT_READY',
        processedDays: [],
        detail: { day: isoDay(decisionDay), ...lagging },
      };
    }
    if (anyLagging)
      logger.warn(`${this.options.name}_data_fallback`, {
        day: isoDay(decisionDay),
        rule: 'missing values follow the research forward-fill',
        ...lagging,
      });

    const bars: Record<string, Bar[]> = {};
    for (const symbol of symbols) bars[symbol] = source.dailyBars(symbol);
    const panel = buildPanel(bars, DAY_MS);
    const n = panel.openTimeMs.length;
    if (n === 0 || panel.openTimeMs[n - 1] < decisionDay) {
      logger.warn(`${this.options.name}_data_not_ready`, {
        day: isoDay(decisionDay),
        reason: 'NO_BAR_FOR_DECISION_DAY',
        lastBarDay: n ? isoDay(panel.openTimeMs[n - 1]) : null,
      });
      return {
        status: 'NOT_READY',
        processedDays: [],
        detail: { reason: 'NO_BAR_FOR_DECISION_DAY' },
      };
    }
    const history: PortfolioHistory =
      fundingHistoryMs > 0 ? { ...panel, funding: this.fundingSeries() } : panel;
    const targets = this.options.strategy.computeTargetSeries(fromDay + DAY_MS, closeD, history);

    const processed: string[] = [];
    let current: PaperPortfolioState =
      state ??
      ({
        version: PAPER_STATE_VERSION,
        strategy: this.options.strategyId,
        candidateId: this.candidate.id,
        definitionHash: this.options.strategy.definitionHash,
        symbols: [...symbols],
        paperEquityUsdt: this.options.paperEquityUsdt,
        firstDecisionDayMs: firstDay,
        lastProcessedDayMs: firstDay - DAY_MS,
        book: emptyPaperBook(symbols, this.options.paperEquityUsdt),
        totals: { fees: 0, slippage: 0, funding: 0, tradedNotional: 0, fills: 0 },
        peakEquity: this.options.paperEquityUsdt,
        lastEquity: this.options.paperEquityUsdt,
        updatedAtMs: this.now(),
      } satisfies PaperPortfolioState);
    if (!state)
      logger.info(`${this.options.name}_paper_started`, {
        firstDecisionDay: isoDay(firstDay),
        paperEquityUsdt: this.options.paperEquityUsdt,
        definitionHash: this.options.strategy.definitionHash,
        symbols,
      });

    for (const target of targets) {
      const t = target.index;
      const dayOpenMs = panel.openTimeMs[t];
      const book = structuredClone(current.book);

      // 1. Settle the day (funding + mark) — the first day has no position yet.
      const closes: Record<string, number> = {};
      const funding: Record<string, FundingEvent[]> = {};
      for (const symbol of symbols) {
        closes[symbol] = panel.series[symbol].close[t];
        funding[symbol] = source.fundingEvents(symbol, dayOpenMs, dayOpenMs + DAY_MS);
      }
      const settlement =
        dayOpenMs > firstDay
          ? settleBar(book, symbols, closes, funding, this.candidate.costs.fundingMultiplier)
          : { equity: book.cash, grossExposure: 0, netExposure: 0, funding: [], fundingPaid: 0 };

      // 2. Targets were computed above from bars ≤ t. 3. Execute at the next open.
      const prices: Record<string, number> = {};
      const priceSources: Record<string, ExecutionPriceSource | null> = {};
      const observedAtMs: Record<string, number | null> = {};
      for (const symbol of symbols) {
        const series = panel.series[symbol];
        observedAtMs[symbol] = null;
        if (t + 1 < n) {
          prices[symbol] = series.open[t + 1];
          priceSources[symbol] = Number.isFinite(prices[symbol]) ? 'PANEL_OPEN' : null;
          continue;
        }
        const live =
          series.firstIndex <= t ? source.nextOpen(symbol, dayOpenMs + DAY_MS) : undefined;
        if (live) {
          prices[symbol] = live.open;
          priceSources[symbol] = 'NEXT_DAY_KLINE_OPEN';
          observedAtMs[symbol] = live.observedAtMs;
        } else if (series.firstIndex <= t) {
          // Grace expired without a next-day kline: research forward-fills the day.
          prices[symbol] = series.close[t];
          priceSources[symbol] = 'FORWARD_FILL';
        } else {
          prices[symbol] = Number.NaN;
          priceSources[symbol] = null;
        }
      }
      const execution = executeAtOpen(
        book,
        symbols,
        prices,
        target.weights,
        this.candidate.costs,
        this.candidate.rebalanceBand,
      );

      const equity = settlement.equity;
      const dailyReturn = dayOpenMs > firstDay ? equity / current.lastEquity - 1 : 0;
      const peakEquity = Math.max(current.peakEquity, equity);
      const drawdown = equity / peakEquity - 1;
      const record: PaperDayRecord = {
        version: PAPER_STATE_VERSION,
        day: isoDay(dayOpenMs),
        dayOpenMs,
        closeTimeMs: dayOpenMs + DAY_MS,
        equity,
        dailyReturn,
        drawdown,
        grossExposure: settlement.grossExposure,
        netExposure: settlement.netExposure,
        funding: [...settlement.funding],
        fundingPaid: settlement.fundingPaid,
        targets: {
          signals: { ...target.signals },
          weights: { ...target.weights },
          grossExposure: target.grossExposure,
        },
        execution: {
          timeMs: dayOpenMs + DAY_MS,
          prices: Object.fromEntries(
            symbols.map((s) => [s, Number.isFinite(prices[s]) ? prices[s] : null]),
          ),
          priceSources,
          observedAtMs,
          equityAtOpen: execution.equityAtOpen,
          fills: [...execution.fills],
          heldInBand: [...execution.heldInBand],
          unpriced: [...execution.unpriced],
          fees: execution.fees,
          slippage: execution.slippage,
          tradedNotional: execution.tradedNotional,
        },
        positionsAfter: { ...book.quantity },
        cashAfter: book.cash,
        processedAtMs: this.now(),
      };
      const next: PaperPortfolioState = {
        ...current,
        lastProcessedDayMs: dayOpenMs,
        book,
        totals: {
          fees: current.totals.fees + execution.fees,
          slippage: current.totals.slippage + execution.slippage,
          funding: current.totals.funding + settlement.fundingPaid,
          tradedNotional: current.totals.tradedNotional + execution.tradedNotional,
          fills: current.totals.fills + execution.fills.length,
        },
        peakEquity,
        lastEquity: equity,
        updatedAtMs: this.now(),
      };
      this.options.store.commitDay(record, next);
      current = next;
      this.state = next;
      this.lastTargets = record.targets.weights;
      processed.push(record.day);
      this.logDay(record, current);
    }
    if (processed.length) await this.sendSummary(current, processed);
    return { status: processed.length ? 'PROCESSED' : 'UP_TO_DATE', processedDays: processed };
  }

  private logDay(record: PaperDayRecord, state: PaperPortfolioState): void {
    const { logger } = this.options;
    const base = { strategy: this.options.strategyId, mode: 'shadow', day: record.day };
    const name = this.options.name;
    logger.info(`${name}_targets_computed`, {
      ...base,
      decisionTimeMs: record.closeTimeMs,
      signals: record.targets.signals,
      weights: record.targets.weights,
      grossExposure: record.targets.grossExposure,
    });
    if (record.funding.length)
      logger.info(`${name}_funding_accrued`, {
        ...base,
        events: record.funding,
        fundingPaid: record.fundingPaid,
      });
    logger.info(`${name}_rebalanced`, {
      ...base,
      executionTimeMs: record.execution.timeMs,
      prices: record.execution.prices,
      priceSources: record.execution.priceSources,
      observedAtMs: record.execution.observedAtMs,
      equityAtOpen: record.execution.equityAtOpen,
      fills: record.execution.fills,
      heldInBand: record.execution.heldInBand,
      fees: record.execution.fees,
      slippage: record.execution.slippage,
      tradedNotional: record.execution.tradedNotional,
    });
    logger.info(`${name}_daily_summary`, {
      ...base,
      equity: record.equity,
      dailyReturn: record.dailyReturn,
      cumulativeReturn: record.equity / state.paperEquityUsdt - 1,
      drawdown: record.drawdown,
      grossExposure: record.grossExposure,
      netExposure: record.netExposure,
      targetGrossExposure: record.targets.grossExposure,
      weights: record.targets.weights,
      totals: state.totals,
    });
  }

  private async sendSummary(
    state: PaperPortfolioState,
    processed: readonly string[],
  ): Promise<void> {
    if (!this.options.notify) return;
    const days = this.options.store.loadDays(state);
    const last = days[days.length - 1];
    if (!last) return;
    const text = formatPortfolioDailySummary({
      kind: this.options.summaryKind,
      mode: 'shadow',
      day: last.day,
      processedDays: processed.length,
      equityUsdt: last.equity,
      dailyReturn: last.dailyReturn,
      totalReturn: last.equity / state.paperEquityUsdt - 1,
      drawdown: last.drawdown,
      grossExposure: last.targets.grossExposure,
      netExposure: Object.values(last.targets.weights).reduce(
        (sum, weight) => sum + (Number.isFinite(weight) ? weight : 0),
        0,
      ),
      fills: last.execution.fills.length,
      costsUsdt: last.execution.fees + last.execution.slippage,
      fundingPaidUsdt: last.fundingPaid,
      weightsLine: formatSymbolWeights(last.targets.weights),
    });
    try {
      await this.options.notify(text);
    } catch (error) {
      this.options.logger.warn(`${this.options.name}_summary_notify_failed`, {
        error: String(error),
      });
    }
  }

  private fundingSeries(): Record<string, FundingSeries> {
    const out: Record<string, FundingSeries> = {};
    for (const symbol of this.options.symbols)
      out[symbol] = this.options.source.fundingSeries(symbol);
    return out;
  }

  /** Runtime/diagnostics view of the paper portfolio. */
  snapshot(): Record<string, unknown> {
    const state = this.state;
    const positions: Record<string, { quantity: number; notional: number | null }> = {};
    if (state)
      for (const symbol of state.symbols) {
        const quantity = state.book.quantity[symbol];
        if (quantity === 0) continue;
        const mark = state.book.lastMark[symbol];
        positions[symbol] = { quantity, notional: mark === null ? null : quantity * mark };
      }
    return {
      strategy: this.options.strategyId,
      mode: 'shadow',
      candidateId: this.candidate.id,
      definitionHash: this.options.strategy.definitionHash,
      symbols: [...this.options.symbols],
      paperEquityUsdt: this.options.paperEquityUsdt,
      disabledReason: this.disabledReason ?? null,
      lastRun: this.lastRun ?? null,
      firstDecisionDay: state ? isoDay(state.firstDecisionDayMs) : null,
      lastProcessedDay: state ? isoDay(state.lastProcessedDayMs) : null,
      equity: state?.lastEquity ?? null,
      peakEquity: state?.peakEquity ?? null,
      drawdown: state ? state.lastEquity / state.peakEquity - 1 : null,
      cash: state?.book.cash ?? null,
      positions,
      lastTargets: this.lastTargets ?? null,
      grossExposure: this.lastTargets
        ? Object.values(this.lastTargets).reduce(
            (sum, weight) => sum + (Number.isFinite(weight) ? Math.abs(weight) : 0),
            0,
          )
        : null,
      totals: state?.totals ?? null,
    };
  }
}
