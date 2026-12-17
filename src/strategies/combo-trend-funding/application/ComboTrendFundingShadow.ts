/**
 * Derived paper portfolio `combo-trend-funding` (H6, pre-registered): every day it reads the
 * persisted day records of the two sleeves — the trend-ensemble and funding-xs paper books —
 * and advances the frozen combination (`../domain/ComboTrendFunding.ts`). It never sends
 * orders and fetches no data of its own.
 *
 * State in `<data_dir>/combo-trend-funding/`: `state.json` (book, last processed day, totals)
 * and `days.jsonl` (one record per day), with the same crash semantics as the paper stores
 * (journal append first, then the atomic state; readers keep the last record per day up to
 * the state's day). Idempotent: only paired days (both sleeves have a record) after the last
 * processed one are added, in order; a day one sleeve has not processed yet is retried later.
 * The base day is the first paired day on or after the pre-registered start (2026-12-18).
 */
import path from 'node:path';
import type { Logger } from '../../../observability/Logger';
import { formatPortfolioDailySummary } from '../../../notifications/PortfolioSummaryMessage';
import { esNumber, esPct } from '../../../shared/spanishFormat';
import {
  appendJsonLine,
  readJson,
  readJsonLines,
  writeJsonAtomic,
} from '../../portfolio/application/DurableFiles';
import type {
  PaperDayRecord,
  PaperPortfolioStore,
} from '../../portfolio/application/PaperPortfolioStore';
import { isoDay } from '../../portfolio/application/PublicDailyMarketDataSource';
import {
  COMBO_TREND_FUNDING_V1,
  type ComboBookState,
  type ComboDefinition,
  type SleevePair,
  comboFingerprint,
  startComboBook,
  stepComboBook,
} from '../domain/ComboTrendFunding';

const DAY_MS = 86_400_000;
export const COMBO_STATE_VERSION = 1;

export function comboTrendFundingDir(dataDir: string): string {
  return path.join(dataDir, 'combo-trend-funding');
}

export interface ComboSleeveSnapshot {
  /** Sleeve equity at the close of the day. */
  readonly equity: number;
  readonly dailyReturn: number;
  readonly grossExposure: number;
  readonly netExposure: number;
  /** Funding paid by the sleeve during the day (negative = received), USDT of the sleeve. */
  readonly fundingPaid: number;
  /** Fees + slippage of the sleeve's rebalance at this day's close (hit the next day). */
  readonly tradingCosts: number;
}

export interface ComboDayRecord {
  version: number;
  day: string;
  dayOpenMs: number;
  equity: number;
  /** Net of the reallocation cost; 0 on the base day. */
  dailyReturn: number;
  grossReturn: number;
  rebalanceCost: number;
  drawdown: number;
  /** Weights applied during the day (null on the base day). */
  weights: SleevePair<number> | null;
  /** Combined exposure at the close (Σ_s drifted weight × sleeve exposure). */
  grossExposure: number;
  netExposure: number;
  /** Funding paid (negative = received) and sleeve trading costs, in combo USDT. */
  fundingPaid: number;
  tradingCosts: number;
  sleeves: SleevePair<ComboSleeveSnapshot>;
  processedAtMs: number;
}

export interface ComboState {
  version: number;
  strategy: 'COMBO_TREND_FUNDING';
  definitionId: string;
  definitionHash: string;
  paperEquityUsdt: number;
  /** Base day (00:00 UTC): first paired day on or after the pre-registered start. */
  firstDecisionDayMs: number;
  lastProcessedDayMs: number;
  book: ComboBookState;
  /** The sleeves' records of the last processed day (costs carried into the next day). */
  lastSleeves: SleevePair<ComboSleeveSnapshot>;
  totals: { rebalanceCost: number; fundingPaid: number; tradingCosts: number };
  updatedAtMs: number;
}

export class ComboStore {
  readonly stateFile: string;
  readonly daysFile: string;

  constructor(readonly dir: string) {
    this.stateFile = path.join(dir, 'state.json');
    this.daysFile = path.join(dir, 'days.jsonl');
  }

  loadState(): ComboState | undefined {
    const state = readJson<ComboState>(this.stateFile);
    if (state && state.version !== COMBO_STATE_VERSION)
      throw new Error(`COMBO_STATE_VERSION_UNSUPPORTED:${state.version}`);
    return state;
  }

  loadDays(state = this.loadState()): ComboDayRecord[] {
    if (!state) return [];
    const byDay = new Map<number, ComboDayRecord>();
    for (const record of readJsonLines<ComboDayRecord>(this.daysFile))
      if (record.dayOpenMs <= state.lastProcessedDayMs) byDay.set(record.dayOpenMs, record);
    return [...byDay.values()].sort((a, b) => a.dayOpenMs - b.dayOpenMs);
  }

  commitDay(record: ComboDayRecord, state: ComboState): void {
    appendJsonLine(this.daysFile, record);
    writeJsonAtomic(this.stateFile, state);
  }
}

export type ComboRunStatus = 'PROCESSED' | 'UP_TO_DATE' | 'NOT_READY' | 'DISABLED' | 'BUSY';

export interface ComboTrendFundingShadowOptions {
  readonly trend: Pick<PaperPortfolioStore, 'loadState' | 'loadDays'>;
  readonly funding: Pick<PaperPortfolioStore, 'loadState' | 'loadDays'>;
  readonly store: ComboStore;
  readonly paperEquityUsdt: number;
  /** Delay after 00:00 UTC by which both sleeves normally processed the previous day. */
  readonly expectedDelayMs: number;
  readonly logger: Logger;
  readonly definition?: ComboDefinition;
  readonly now?: () => number;
  /**
   * Informational daily summary (sleeve weights, reallocation, equity) after a run that
   * processed days; routed by `telegram.notifications.combo_daily_summary`. Failures are
   * logged and never affect the book.
   */
  readonly notify?: (text: string) => Promise<void>;
}

/** Sleeve view of a paper day record; tradingCosts are the rebalance at its close. */
export function sleeveSnapshot(record: PaperDayRecord): ComboSleeveSnapshot {
  return {
    equity: record.equity,
    dailyReturn: record.dailyReturn,
    grossExposure: record.grossExposure,
    netExposure: record.netExposure,
    fundingPaid: record.fundingPaid,
    tradingCosts: record.execution.fees + record.execution.slippage,
  };
}

const finiteOr0 = (value: number) => (Number.isFinite(value) ? value : 0);

export class ComboTrendFundingShadow {
  private state: ComboState | undefined;
  private disabledReason: string | undefined;
  private running = false;
  private lastRun: { atMs: number; status: ComboRunStatus; detail?: unknown } | undefined;
  private lastRecord: ComboDayRecord | undefined;
  private readonly definition: ComboDefinition;
  private readonly definitionHash: string;
  private readonly now: () => number;

  constructor(private readonly options: ComboTrendFundingShadowOptions) {
    this.definition = options.definition ?? COMBO_TREND_FUNDING_V1;
    this.definitionHash = comboFingerprint(this.definition);
    this.now = options.now ?? Date.now;
    try {
      this.state = options.store.loadState();
    } catch (error) {
      this.disable('STATE_UNREADABLE', { error: String(error) });
    }
    const state = this.state;
    if (state) {
      const problems: string[] = [];
      if (state.definitionHash !== this.definitionHash)
        problems.push(`definitionHash ${state.definitionHash} != ${this.definitionHash}`);
      if (state.paperEquityUsdt !== options.paperEquityUsdt)
        problems.push(`paper_equity_usdt ${state.paperEquityUsdt} != ${options.paperEquityUsdt}`);
      if (problems.length) this.disable('STATE_INCOMPATIBLE_WITH_CONFIG', { problems });
      else
        try {
          this.lastRecord = options.store.loadDays(state).at(-1);
        } catch {
          // Only the startup view (exposure) uses it; processing re-reads the files.
        }
    }
  }

  private disable(reason: string, detail: Record<string, unknown> = {}): void {
    this.disabledReason = reason;
    this.options.logger.error('combo_trend_funding_disabled', {
      reason,
      dir: this.options.store.dir,
      ...detail,
    });
  }

  cancel(): void {}

  async runDue(): Promise<{ status: ComboRunStatus; processedDays: readonly string[] }> {
    if (this.disabledReason) return this.finish('DISABLED', [], { reason: this.disabledReason });
    if (this.running) return { status: 'BUSY', processedDays: [] };
    this.running = true;
    try {
      const result = this.process();
      if (result.status === 'PROCESSED') await this.sendSummary(result.processedDays);
      return result;
    } finally {
      this.running = false;
    }
  }

  private finish(
    status: ComboRunStatus,
    processedDays: readonly string[],
    detail?: Record<string, unknown>,
  ) {
    this.lastRun = { atMs: this.now(), status, detail };
    return { status, processedDays };
  }

  private process(): { status: ComboRunStatus; processedDays: readonly string[] } {
    const { logger } = this.options;
    const trendState = this.options.trend.loadState();
    const fundingState = this.options.funding.loadState();
    const startMs = Date.parse(`${this.definition.startDay}T00:00:00Z`);
    // Latest decision day the sleeves should have processed by now.
    const expectedDay =
      Math.floor((this.now() - this.options.expectedDelayMs) / DAY_MS) * DAY_MS - DAY_MS;
    const upToDate = () =>
      this.state && this.state.lastProcessedDayMs >= expectedDay
        ? this.finish('UP_TO_DATE', [])
        : this.finish('NOT_READY', [], { reason: 'SLEEVES_NOT_PROCESSED_YET' });
    // Nothing to do before the pre-registered start's first close (no retry loop either).
    if (!this.state && expectedDay < startMs) return this.finish('UP_TO_DATE', []);
    if (!trendState || !fundingState) return upToDate();
    const through = Math.min(trendState.lastProcessedDayMs, fundingState.lastProcessedDayMs);
    const after = this.state?.lastProcessedDayMs ?? startMs - DAY_MS;
    if (through <= after) return upToDate();

    const pick = (days: PaperDayRecord[]) =>
      new Map(days.filter((d) => d.dayOpenMs > after - DAY_MS).map((d) => [d.dayOpenMs, d]));
    const trendDays = pick(this.options.trend.loadDays(trendState));
    const fundingDays = pick(this.options.funding.loadDays(fundingState));
    const paired = [...trendDays.keys()]
      .filter((day) => day > after && day <= through && fundingDays.has(day))
      .sort((a, b) => a - b);

    const processed: string[] = [];
    let current = this.state;
    for (const dayMs of paired) {
      const sleeves = {
        trend: sleeveSnapshot(trendDays.get(dayMs)!),
        funding: sleeveSnapshot(fundingDays.get(dayMs)!),
      };
      let record: ComboDayRecord;
      let next: ComboState;
      if (!current) {
        const book = startComboBook(sleeves, this.options.paperEquityUsdt);
        record = this.record(dayMs, book, null, sleeves, 0, 0, 0, 0, 0);
        next = {
          version: COMBO_STATE_VERSION,
          strategy: 'COMBO_TREND_FUNDING',
          definitionId: this.definition.id,
          definitionHash: this.definitionHash,
          paperEquityUsdt: this.options.paperEquityUsdt,
          firstDecisionDayMs: dayMs,
          lastProcessedDayMs: dayMs,
          book,
          lastSleeves: sleeves,
          totals: { rebalanceCost: 0, fundingPaid: 0, tradingCosts: 0 },
          updatedAtMs: this.now(),
        };
        logger.info('combo_trend_funding_started', {
          baseDay: isoDay(dayMs),
          definitionHash: this.definitionHash,
          paperEquityUsdt: this.options.paperEquityUsdt,
        });
      } else {
        const book = structuredClone(current.book);
        const prevEquity = book.equity;
        const step = stepComboBook(book, sleeves, this.definition);
        const share = (s: 'trend' | 'funding', usd: number) =>
          (step.weights[s] * usd * prevEquity) / current!.lastSleeves[s].equity;
        const fundingPaid =
          share('funding', sleeves.funding.fundingPaid) + share('trend', sleeves.trend.fundingPaid);
        const tradingCosts =
          share('funding', current.lastSleeves.funding.tradingCosts) +
          share('trend', current.lastSleeves.trend.tradingCosts);
        record = this.record(
          dayMs,
          book,
          step.weights,
          sleeves,
          step.dailyReturn,
          step.grossReturn,
          step.rebalanceCost,
          fundingPaid,
          tradingCosts,
        );
        next = {
          ...current,
          lastProcessedDayMs: dayMs,
          book,
          lastSleeves: sleeves,
          totals: {
            rebalanceCost: current.totals.rebalanceCost + step.rebalanceCost * prevEquity,
            fundingPaid: current.totals.fundingPaid + fundingPaid,
            tradingCosts: current.totals.tradingCosts + tradingCosts,
          },
          updatedAtMs: this.now(),
        };
      }
      this.options.store.commitDay(record, next);
      current = next;
      this.state = next;
      processed.push(record.day);
      this.lastRecord = record;
      logger.info('combo_trend_funding_daily_summary', {
        strategy: 'COMBO_TREND_FUNDING',
        mode: 'shadow',
        day: record.day,
        equity: record.equity,
        dailyReturn: record.dailyReturn,
        cumulativeReturn: record.equity / next.paperEquityUsdt - 1,
        drawdown: record.drawdown,
        weights: record.weights,
        rebalanceCost: record.rebalanceCost,
      });
    }
    if (processed.length === 0) return upToDate();
    return this.finish('PROCESSED', processed);
  }

  private async sendSummary(processed: readonly string[]): Promise<void> {
    const last = this.lastRecord;
    const state = this.state;
    if (!this.options.notify || !last || !state) return;
    const weights = last.weights
      ? `Pesos: tendencia ${esNumber(last.weights.trend * 100, 0)} % · funding ${esNumber(last.weights.funding * 100, 0)} %`
      : 'Pesos: día base (50/50)';
    const text = formatPortfolioDailySummary({
      kind: 'combo',
      mode: 'shadow',
      day: last.day,
      processedDays: processed.length,
      equityUsdt: last.equity,
      dailyReturn: last.dailyReturn,
      totalReturn: last.equity / state.paperEquityUsdt - 1,
      drawdown: last.drawdown,
      grossExposure: last.grossExposure,
      netExposure: last.netExposure,
      costsUsdt: last.tradingCosts,
      fundingPaidUsdt: last.fundingPaid,
      extraLine: `Coste de reasignación ${esPct(last.rebalanceCost)} · desde ${this.definition.startDay}`,
      weightsLine: weights,
    });
    try {
      await this.options.notify(text);
    } catch (error) {
      this.options.logger.warn('combo_trend_funding_summary_notify_failed', {
        error: String(error),
      });
    }
  }

  private record(
    dayMs: number,
    book: ComboBookState,
    weights: SleevePair<number> | null,
    sleeves: SleevePair<ComboSleeveSnapshot>,
    dailyReturn: number,
    grossReturn: number,
    rebalanceCost: number,
    fundingPaid: number,
    tradingCosts: number,
  ): ComboDayRecord {
    const drift = book.drifted ?? { trend: 0.5, funding: 0.5 };
    return {
      version: COMBO_STATE_VERSION,
      day: isoDay(dayMs),
      dayOpenMs: dayMs,
      equity: book.equity,
      dailyReturn,
      grossReturn,
      rebalanceCost,
      drawdown: book.equity / book.peakEquity - 1,
      weights,
      grossExposure:
        drift.trend * finiteOr0(sleeves.trend.grossExposure) +
        drift.funding * finiteOr0(sleeves.funding.grossExposure),
      netExposure:
        drift.trend * finiteOr0(sleeves.trend.netExposure) +
        drift.funding * finiteOr0(sleeves.funding.netExposure),
      fundingPaid,
      tradingCosts,
      sleeves,
      processedAtMs: this.now(),
    };
  }

  snapshot(): Record<string, unknown> {
    const state = this.state;
    return {
      strategy: 'COMBO_TREND_FUNDING',
      mode: 'shadow',
      definitionId: this.definition.id,
      definitionHash: this.definitionHash,
      preRegistration: this.definition.prereg,
      startDay: this.definition.startDay,
      paperEquityUsdt: this.options.paperEquityUsdt,
      disabledReason: this.disabledReason ?? null,
      lastRun: this.lastRun ?? null,
      firstDecisionDay: state ? isoDay(state.firstDecisionDayMs) : null,
      lastProcessedDay: state ? isoDay(state.lastProcessedDayMs) : null,
      equity: state?.book.equity ?? null,
      peakEquity: state?.book.peakEquity ?? null,
      drawdown: state ? state.book.equity / state.book.peakEquity - 1 : null,
      grossExposure: this.lastRecord?.grossExposure ?? null,
      nextWeights: state
        ? state.book.history.trend.length >= this.definition.minObservations
          ? 'inverse-vol'
          : '50/50'
        : null,
      totals: state?.totals ?? null,
    };
  }
}
