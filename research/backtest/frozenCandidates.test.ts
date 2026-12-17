import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DAY_MS } from './bars';
import {
  ENS_1D_LS,
  IS_PERIOD,
  OOS_FROM,
  PERP_BASE_COSTS,
  XS_7D_R1D,
  canonicalJson,
} from './frozenCandidates';
import { DEFAULT_COSTS } from './engine';
import { ENS_1D_LS as TREND_ENS_1D_LS } from './trendCandidate';

const sha256 = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/**
 * The candidates were frozen by the trend v1 and funding carry v1 studies and are monitored
 * every month WITHOUT retuning. If one of these hashes changes, the frozen definition was
 * edited: that is a new hypothesis with its own pre-registration (PROTOCOL.md, rule 8), not a
 * fix. Do not update the pinned hash to make this test pass.
 */
describe('frozen candidates', () => {
  it('pins ens-1d-LS exactly as frozen by the trend-following study v1', () => {
    expect(sha256(ENS_1D_LS)).toBe(
      'aebeb6d0782285da05f2abf31f24b7d99207d1cd252e26bffe6696615f4476c0',
    );
  });

  it('pins xs-7d-r1d exactly as frozen by the funding carry study v1', () => {
    expect(sha256(XS_7D_R1D)).toBe(
      'b02b83a2e775d1fdc74fa98abff3edfd16369c7bf8fbf3d88350213eb0e25df3',
    );
  });

  it('keeps the readable shape of the frozen definitions', () => {
    expect(ENS_1D_LS.rules).toHaveLength(6);
    expect(ENS_1D_LS.intervalMs).toBe(DAY_MS);
    expect(ENS_1D_LS.sizing).toMatchObject({ targetVol: 0.2, maxGrossLeverage: 2 });
    expect(XS_7D_R1D).toMatchObject({ lookbackDays: 7, rebalanceEvery: 1, grossWeight: 1 });
    expect(PERP_BASE_COSTS).toEqual(DEFAULT_COSTS);
    expect(IS_PERIOD).toEqual(['2020-01-01', '2023-12-31']);
    expect(OOS_FROM).toBe('2024-01-01');
  });

  it('shares the trend definition with trendCandidate.ts (single source of truth)', () => {
    expect(ENS_1D_LS.id).toBe(TREND_ENS_1D_LS.id);
    expect(ENS_1D_LS.rules).toBe(TREND_ENS_1D_LS.rules);
    expect(ENS_1D_LS.sizing).toBe(TREND_ENS_1D_LS.sizing);
    expect(ENS_1D_LS.costs).toBe(TREND_ENS_1D_LS.costs);
  });

  it('serializes canonically regardless of key order', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: undefined }] })).toBe('{"a":[{"d":2}],"b":1}');
  });

  it('cannot be mutated at runtime', () => {
    expect(Object.isFrozen(ENS_1D_LS)).toBe(true);
    expect(Object.isFrozen(ENS_1D_LS.rules)).toBe(true);
    expect(Object.isFrozen(XS_7D_R1D)).toBe(true);
  });
});
