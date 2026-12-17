/**
 * Trend-following v1 rule set and sizing (docs/research/reports/2026-12-trend-following-v1.md)
 * and the frozen candidate `ens-1d-LS`, shared by the v1 study and every later test of the
 * candidate so they run exactly the same definition.
 *
 * The definition lives in the bot's domain (`src/strategies/trend-ensemble/domain/`), which
 * runs it in shadow; research imports it from there (research may import `src/`, never the
 * reverse). `candidateFingerprint` hashes the full definition (rules, interval, direction,
 * sizing, costs); a test pins it so any parameter change fails loudly.
 */
export {
  ENS_1D_LO,
  ENS_1D_LS,
  TREND_V1_RULES,
  type TrendCandidate,
  candidateFingerprint,
  trendV1Sizing,
} from '../../src/strategies/trend-ensemble/domain/TrendEnsembleDefinition';
