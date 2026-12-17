/**
 * Wires the pre-registered combination H6 (`combo-trend-funding`): a derived paper
 * portfolio that reads the trend-ensemble and funding-xs paper stores once a day, after both
 * sleeves' delays, and retries while either sleeve has not processed the day. Returns
 * undefined when off (config, `bot.mode` ceiling, or a sleeve off). No orders, no network.
 * Paths: `<runtime.data_dir>/combo-trend-funding/` (reads `trend-ensemble/`, `funding-xs/`).
 */
import type { Logger } from '../observability/Logger';
import type { ComboTrendFundingSettings } from '../config/views';
import {
  DailyPortfolioScheduler,
  type PortfolioStrategyRuntime,
} from '../runtime/DailyPortfolioScheduler';
import {
  ComboStore,
  ComboTrendFundingShadow,
  comboTrendFundingDir,
} from '../strategies/combo-trend-funding/application/ComboTrendFundingShadow';
import { fundingXsDir } from '../strategies/funding-xs/application/FundingXsShadow';
import { PaperPortfolioStore } from '../strategies/portfolio/application/PaperPortfolioStore';
import { trendEnsembleDir } from './TrendEnsembleComposition';

/** Runs this long after the later of the two sleeves' delays (they normally finish first). */
export const COMBO_EXTRA_DELAY_MS = 60_000;

export function composeComboTrendFunding(input: {
  settings: ComboTrendFundingSettings;
  /** Rebalance delays of the two sleeves (ms after 00:00 UTC). */
  sleeveDelaysMs: readonly number[];
  dataDir: string;
  logger: Logger;
  /** Daily summary sender (channel per `telegram.notifications.combo_daily_summary`). */
  notify?: (text: string) => Promise<void>;
}): PortfolioStrategyRuntime | undefined {
  const { settings, logger } = input;
  if (settings.mode === 'off') return undefined;
  const delayMs = Math.max(...input.sleeveDelaysMs) + COMBO_EXTRA_DELAY_MS;
  const combo = new ComboTrendFundingShadow({
    trend: new PaperPortfolioStore(trendEnsembleDir(input.dataDir)),
    funding: new PaperPortfolioStore(fundingXsDir(input.dataDir)),
    store: new ComboStore(comboTrendFundingDir(input.dataDir)),
    paperEquityUsdt: settings.paperEquityUsdt,
    expectedDelayMs: delayMs,
    logger,
    notify: input.notify,
  });
  const scheduler = new DailyPortfolioScheduler({
    job: { name: 'combo_trend_funding', runDue: () => combo.runDue() },
    delayMs,
    logger,
  });
  return {
    name: 'combo_trend_funding',
    mode: 'shadow',
    start: () => scheduler.start(),
    stop: () => scheduler.stop(),
    snapshot: () => ({ ...combo.snapshot(), scheduler: scheduler.health() }),
  };
}
