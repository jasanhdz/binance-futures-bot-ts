/**
 * The 15 pre-registered families (57 cells) of the broad search v1, stage 1
 * (docs/research/reports/2026-12-broad-search-v1-prereg.md, section 6). Rules are
 * transcribed literally from the pre-registration; do not change them (a change is a new
 * hypothesis).
 *
 * Every rule decides on the closed bar t with data up to t and enters at the open of the
 * next bar; `families.test.ts` checks that truncating the data never changes a trade that
 * closes before the truncation point.
 */
import {
  type BarInterval,
  type Cell,
  type CellRun,
  type Dataset,
  type Side,
  type Trade,
  legTrade,
} from './screening';
import {
  DAY_MS,
  HOUR_MS,
  type Series,
  closeReturns,
  indexAt,
  lastTime,
  lowerBound,
  prefixSums,
  utcHour,
  utcWeekday,
  windowMean,
  windowStd,
} from './series';

export const U12 = [
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'LINKUSDT',
  'LTCUSDT',
  'AVAXUSDT',
  'DOTUSDT',
  'TRXUSDT',
] as const;
export const ALTS = U12.filter((s) => s !== 'BTCUSDT');
export const F14_SYMBOLS = ['BTCUSDT', 'ETHUSDT'] as const;
export const PAIRS: readonly (readonly [string, string])[] = [
  ['ETHUSDT', 'BTCUSDT'],
  ['BNBUSDT', 'BTCUSDT'],
  ['LTCUSDT', 'BTCUSDT'],
  ['SOLUSDT', 'ETHUSDT'],
  ['LINKUSDT', 'ETHUSDT'],
];

const COST_DEFAULT = 14; // 2 × (5 taker + 2 slippage)
const COST_SHORT = 16; // 2 × (5 taker + 3 slippage), 1m / 5m families
const MAKER_SHORT = 10; // maker entry 2 + taker exit 5 + 3 slippage (reported only)

function available(data: Dataset, symbols: readonly string[], interval: BarInterval): Series[] {
  const out: Series[] = [];
  for (const symbol of symbols) {
    if (!data.symbols.includes(symbol)) continue;
    const series = data.bars(symbol, interval);
    if (series && series.t.length > 1) out.push(series);
  }
  return out;
}

// ---------------------------------------------------------------- generic scanners

type Signal = (i: number) => 0 | Side;

/**
 * Scans a series bar by bar: a signal on closed bar i enters at the open of bar i+1 and
 * exits `holdBars` bars later (by timestamp). Signals during an open trade are ignored;
 * the next decision bar is the exit bar. Stops when the exit would be beyond the data.
 */
export function scanFixed(series: Series, holdBars: number, signal: Signal, start = 0): Trade[] {
  const { t, intervalMs } = series;
  const n = t.length;
  const end = lastTime(series);
  const out: Trade[] = [];
  let i = Math.max(0, start);
  while (i < n - 1) {
    const side = signal(i);
    if (side === 0) {
      i += 1;
      continue;
    }
    const e = i + 1;
    if (t[e] !== t[i] + intervalMs) {
      i += 1;
      continue;
    }
    const exitTime = t[e] + holdBars * intervalMs;
    if (exitTime > end) break;
    const x = indexAt(series, exitTime);
    if (x < 0) {
      i += 1;
      continue;
    }
    out.push(legTrade(series, side, e, x));
    i = x;
  }
  return out;
}

/**
 * Like `scanFixed` but exits at the open after the first closed bar k ≥ entry where
 * `exitWhen(k, side)` holds, or after `maxBars` bars.
 */
export function scanVariable(
  series: Series,
  maxBars: number,
  signal: Signal,
  exitWhen: (k: number, side: Side) => boolean,
  start = 0,
): Trade[] {
  const { t, intervalMs } = series;
  const n = t.length;
  const out: Trade[] = [];
  let i = Math.max(0, start);
  while (i < n - 1) {
    const side = signal(i);
    if (side === 0) {
      i += 1;
      continue;
    }
    const e = i + 1;
    if (t[e] !== t[i] + intervalMs) {
      i += 1;
      continue;
    }
    let x = -1;
    for (let k = e; k < n - 1; k += 1) {
      if (k + 1 - e >= maxBars || exitWhen(k, side)) {
        x = k + 1;
        break;
      }
    }
    if (x < 0) break;
    out.push(legTrade(series, side, e, x));
    i = x;
  }
  return out;
}

/** Bollinger mid and population sd of the `period` closes ending at i (NaN before). */
function bollinger(series: Series, period: number): { mid: Float64Array; sd: Float64Array } {
  const n = series.c.length;
  const sums = prefixSums(series.c);
  const mid = new Float64Array(n).fill(Number.NaN);
  const sd = new Float64Array(n).fill(Number.NaN);
  for (let i = period - 1; i < n; i += 1) {
    mid[i] = windowMean(sums, i - period + 1, i + 1);
    sd[i] = windowStd(sums, i - period + 1, i + 1);
  }
  return { mid, sd };
}

function sign(x: number): 0 | Side {
  return x > 0 ? 1 : x < 0 ? -1 : 0;
}

function sampleStd(values: readonly number[]): number {
  if (values.length < 2) return Number.NaN;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  let s = 0;
  for (const v of values) s += (v - m) ** 2;
  return Math.sqrt(s / (values.length - 1));
}

/** Single-leg trade between the bars opening at `entryMs` and `exitMs`, if both exist. */
function tradeAt(series: Series, side: Side, entryMs: number, exitMs: number): Trade | undefined {
  const e = indexAt(series, entryMs);
  if (e < 0) return undefined;
  const x = indexAt(series, exitMs);
  if (x < 0) return undefined;
  return legTrade(series, side, e, x);
}

function dayRangeOf(data: Dataset, series: readonly Series[]): { first: number; last: number } {
  let first = Number.POSITIVE_INFINITY;
  for (const s of series) if (s.t.length > 0) first = Math.min(first, s.t[0]);
  return { first: Math.floor(first / DAY_MS), last: Math.floor((data.endMs - 1) / DAY_MS) };
}

function matched(interval: BarInterval, matchHour: boolean): Cell['control'] {
  return { kind: 'matched', interval, matchHour };
}

// ---------------------------------------------------------------- F1 seasonality

function pooledHourly(data: Dataset): { firstDay: number; days: number; ret: Float64Array } {
  return data.memo('f1:pooled-hourly', () => {
    const series = available(data, U12, '1h');
    const { first, last } = dayRangeOf(data, series);
    const days = Math.max(0, last - first + 1);
    const sum = new Float64Array(days * 24);
    const count = new Float64Array(days * 24);
    for (const s of series) {
      for (let i = 0; i + 1 < s.t.length; i += 1) {
        if (s.t[i + 1] !== s.t[i] + HOUR_MS) continue;
        const slot = Math.floor(s.t[i] / HOUR_MS) - first * 24;
        if (slot < 0 || slot >= days * 24) continue;
        sum[slot] += s.o[i + 1] / s.o[i] - 1;
        count[slot] += 1;
      }
    }
    const ret = new Float64Array(days * 24);
    for (let k = 0; k < ret.length; k += 1) ret[k] = count[k] > 0 ? sum[k] / count[k] : Number.NaN;
    return { firstDay: first, days, ret };
  });
}

function hourOfDayCell(lookbackDays: number): Cell {
  return {
    id: `F1-hod-L${lookbackDays}`,
    family: 'F1',
    description: `Hora del día: comprar la mejor hora y vender la peor de los ${lookbackDays} días anteriores (media de U12)`,
    roundTripBps: COST_DEFAULT,
    blockDays: 1,
    control: matched('1h', false),
    run(data) {
      const { firstDay, days, ret } = pooledHourly(data);
      const series = available(data, U12, '1h');
      const trades: Trade[] = [];
      for (let d = lookbackDays; d < days; d += 1) {
        const means: number[] = [];
        for (let h = 0; h < 24; h += 1) {
          let s = 0;
          let c = 0;
          for (let j = d - lookbackDays; j < d; j += 1) {
            const value = ret[j * 24 + h];
            if (Number.isFinite(value)) {
              s += value;
              c += 1;
            }
          }
          means.push(c >= lookbackDays / 2 ? s / c : Number.NaN);
        }
        if (means.some((m) => !Number.isFinite(m))) continue;
        let best = 0;
        let worst = 0;
        means.forEach((m, h) => {
          if (m > means[best]) best = h;
          if (m < means[worst]) worst = h;
        });
        const dayMs = (firstDay + d) * DAY_MS;
        for (const s of series) {
          const long = tradeAt(s, 1, dayMs + best * HOUR_MS, dayMs + (best + 1) * HOUR_MS);
          if (long) trades.push(long);
          const short = tradeAt(s, -1, dayMs + worst * HOUR_MS, dayMs + (worst + 1) * HOUR_MS);
          if (short) trades.push(short);
        }
      }
      return { trades };
    },
  };
}

function pooledDaily(data: Dataset): { firstDay: number; days: number; ret: Float64Array } {
  return data.memo('f1:pooled-daily', () => {
    const series = available(data, U12, '1h');
    const { first, last } = dayRangeOf(data, series);
    const days = Math.max(0, last - first + 1);
    const ret = new Float64Array(days).fill(Number.NaN);
    for (let d = 0; d < days; d += 1) {
      const dayMs = (first + d) * DAY_MS;
      let s = 0;
      let c = 0;
      for (const series1h of series) {
        const e = indexAt(series1h, dayMs);
        const x = indexAt(series1h, dayMs + DAY_MS);
        if (e < 0 || x < 0) continue;
        s += series1h.o[x] / series1h.o[e] - 1;
        c += 1;
      }
      if (c > 0) ret[d] = s / c;
    }
    return { firstDay: first, days, ret };
  });
}

function dayOfWeekCell(weeks: number): Cell {
  return {
    id: `F1-dow-W${weeks}`,
    family: 'F1',
    description: `Día de la semana: comprado el mejor día y vendido el peor de las ${weeks} semanas anteriores`,
    roundTripBps: COST_DEFAULT,
    blockDays: 7,
    control: matched('1h', false),
    run(data) {
      const { firstDay, days, ret } = pooledDaily(data);
      const series = available(data, U12, '1h');
      const trades: Trade[] = [];
      for (let d = 7 * weeks; d < days; d += 1) {
        const sum = new Array<number>(7).fill(0);
        const count = new Array<number>(7).fill(0);
        for (let j = d - 7 * weeks; j < d; j += 1) {
          if (!Number.isFinite(ret[j])) continue;
          const wd = utcWeekday((firstDay + j) * DAY_MS);
          sum[wd] += ret[j];
          count[wd] += 1;
        }
        if (count.some((c) => c < weeks / 2)) continue;
        const means = sum.map((s, i) => s / count[i]);
        let best = 0;
        let worst = 0;
        means.forEach((m, wd) => {
          if (m > means[best]) best = wd;
          if (m < means[worst]) worst = wd;
        });
        const dayMs = (firstDay + d) * DAY_MS;
        const wd = utcWeekday(dayMs);
        const side: 0 | Side = wd === best ? 1 : wd === worst ? -1 : 0;
        if (side === 0) continue;
        for (const s of series) {
          const trade = tradeAt(s, side, dayMs, dayMs + DAY_MS);
          if (trade) trades.push(trade);
        }
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F2 funding timestamps

const FUNDING_THRESHOLD = 0.0001;

function fundingCell(phase: 'pre' | 'post', windowHours: number): Cell {
  return {
    id: `F2-${phase}-${windowHours}h`,
    family: 'F2',
    description:
      phase === 'pre'
        ? `${windowHours} h antes del cobro: vendido si el último funding > 0,01 %, comprado si < 0`
        : `${windowHours} h después del cobro: comprado si el funding liquidado > 0,01 %, vendido si < 0`,
    roundTripBps: COST_DEFAULT,
    blockDays: 1,
    control: matched('1h', false),
    run(data) {
      const trades: Trade[] = [];
      for (const series of available(data, U12, '1h')) {
        const events = data
          .funding(series.symbol)
          .map((e) => ({ time: Math.round(e.timeMs / HOUR_MS) * HOUR_MS, rate: e.rate }))
          .filter((e) => e.time < data.endMs);
        for (let k = 1; k < events.length; k += 1) {
          const { time, rate } = events[k];
          if (utcHour(time) % 8 !== 0) continue;
          const reference = phase === 'pre' ? events[k - 1].rate : rate;
          const up: 0 | Side = reference > FUNDING_THRESHOLD ? 1 : reference < 0 ? -1 : 0;
          if (up === 0) continue;
          const trade =
            phase === 'pre'
              ? tradeAt(series, up === 1 ? -1 : 1, time - windowHours * HOUR_MS, time)
              : tradeAt(series, up, time, time + windowHours * HOUR_MS);
          if (trade) trades.push(trade);
        }
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F3 opening range

function openingRangeCell(hours: number): Cell {
  return {
    id: `F3-or${hours}`,
    family: 'F3',
    description: `Ruptura del rango de las ${hours} primeras horas UTC; salida al final del día`,
    roundTripBps: COST_DEFAULT,
    blockDays: 1,
    control: matched('1h', true),
    run(data) {
      const trades: Trade[] = [];
      for (const s of available(data, U12, '1h')) {
        const firstDay = Math.floor(s.t[0] / DAY_MS);
        const lastDay = Math.floor(lastTime(s) / DAY_MS);
        for (let d = firstDay; d <= lastDay; d += 1) {
          const dayMs = d * DAY_MS;
          let high = Number.NEGATIVE_INFINITY;
          let low = Number.POSITIVE_INFINITY;
          let complete = true;
          for (let k = 0; k < hours; k += 1) {
            const b = indexAt(s, dayMs + k * HOUR_MS);
            if (b < 0) {
              complete = false;
              break;
            }
            high = Math.max(high, s.h[b]);
            low = Math.min(low, s.l[b]);
          }
          if (!complete) continue;
          for (let k = hours; k <= 22; k += 1) {
            const b = indexAt(s, dayMs + k * HOUR_MS);
            if (b < 0) continue;
            const side: 0 | Side = s.c[b] > high ? 1 : s.c[b] < low ? -1 : 0;
            if (side === 0) continue;
            const trade = tradeAt(s, side, dayMs + (k + 1) * HOUR_MS, dayMs + DAY_MS);
            if (trade) trades.push(trade);
            break;
          }
        }
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F4 volatility squeeze

function squeezeCell(interval: '1h' | '4h', holdBars: number): Cell {
  const holdHours = holdBars * (interval === '1h' ? 1 : 4);
  return {
    id: `F4-${interval}-H${holdBars}`,
    family: 'F4',
    description: `Compresión de Bollinger (≤ p20 de 250) y ruptura en velas de ${interval}; mantener ${holdBars} velas`,
    roundTripBps: COST_DEFAULT,
    blockDays: holdHours >= 24 ? 7 : 1,
    control: matched(interval, true),
    run(data) {
      const trades: Trade[] = [];
      for (const s of available(data, U12, interval)) {
        const { mid, sd } = bollinger(s, 20);
        const width = new Float64Array(s.c.length);
        for (let i = 0; i < width.length; i += 1) width[i] = (4 * sd[i]) / mid[i];
        const signal: Signal = (t) => {
          if (t < 19 + 250) return 0;
          const side: 0 | Side =
            s.c[t] > mid[t] + 2 * sd[t] ? 1 : s.c[t] < mid[t] - 2 * sd[t] ? -1 : 0;
          if (side === 0) return 0;
          const ref = width[t - 1];
          let below = 0;
          for (let j = t - 250; j < t; j += 1) if (width[j] < ref) below += 1;
          return below < 50 ? side : 0;
        };
        trades.push(...scanFixed(s, holdBars, signal));
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F5 BTC lead / alt lag

interface ZInputs {
  readonly r1: Float64Array;
  readonly sums: { s: Float64Array; s2: Float64Array };
}

function zInputs(data: Dataset, series: Series, key: string): ZInputs {
  return data.memo(`z:${key}:${series.symbol}`, () => {
    const r1 = closeReturns(series);
    return { r1, sums: prefixSums(r1) };
  });
}

/** z of the 3-bar return at bar i against σ(1-bar returns of i−288..i−1)·√3. */
function threeBarZ(series: Series, inputs: ZInputs, i: number): number {
  if (i < 289) return Number.NaN;
  const sigma = windowStd(inputs.sums, i - 288, i) * Math.sqrt(3);
  if (!(sigma > 0)) return Number.NaN;
  return (series.c[i] / series.c[i - 3] - 1) / sigma;
}

function btcLeadCell(z0: number, holdBars: number): Cell {
  return {
    id: `F5-z${z0}-H${holdBars}`,
    family: 'F5',
    description: `BTC se mueve ≥ ${z0} σ en 15 min y la alt < la mitad: alt en la dirección de BTC ${holdBars * 5} min`,
    roundTripBps: COST_SHORT,
    makerRoundTripBps: MAKER_SHORT,
    blockDays: 1,
    control: matched('5m', true),
    run(data) {
      const btc = data.symbols.includes('BTCUSDT') ? data.bars('BTCUSDT', '5m') : undefined;
      if (!btc) return { trades: [] };
      const btcZ = zInputs(data, btc, '5m');
      const alts = available(data, ALTS, '5m').map((series) => ({
        series,
        z: zInputs(data, series, '5m'),
        freeFrom: Number.NEGATIVE_INFINITY,
        done: false,
      }));
      const trades: Trade[] = [];
      for (let i = 289; i < btc.t.length; i += 1) {
        const zB = threeBarZ(btc, btcZ, i);
        if (!(Math.abs(zB) >= z0)) continue;
        const direction: Side = zB > 0 ? 1 : -1;
        const time = btc.t[i];
        for (const alt of alts) {
          if (alt.done || time < alt.freeFrom) continue;
          const s = alt.series;
          const j = indexAt(s, time);
          if (j < 0) continue;
          const zA = threeBarZ(s, alt.z, j);
          if (!Number.isFinite(zA) || !(zA * direction < 0.5 * Math.abs(zB))) continue;
          const e = j + 1;
          if (e >= s.t.length || s.t[e] !== time + s.intervalMs) continue;
          const exitTime = s.t[e] + holdBars * s.intervalMs;
          if (exitTime > lastTime(s)) {
            alt.done = true;
            continue;
          }
          const x = indexAt(s, exitTime);
          if (x < 0) continue;
          trades.push(legTrade(s, direction, e, x));
          alt.freeFrom = s.t[x];
        }
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F6 pairs

interface PairSeries {
  readonly label: string;
  readonly t: Float64Array;
  readonly oA: Float64Array;
  readonly oB: Float64Array;
  readonly spread: Float64Array;
}

function pairSeries(data: Dataset, a: string, b: string): PairSeries | undefined {
  return data.memo(`pair:${a}/${b}`, () => {
    if (!data.symbols.includes(a) || !data.symbols.includes(b)) return undefined;
    const sa = data.bars(a, '1h');
    const sb = data.bars(b, '1h');
    if (!sa || !sb) return undefined;
    const t: number[] = [];
    const oA: number[] = [];
    const oB: number[] = [];
    const spread: number[] = [];
    let i = 0;
    let j = 0;
    while (i < sa.t.length && j < sb.t.length) {
      if (sa.t[i] < sb.t[j]) i += 1;
      else if (sa.t[i] > sb.t[j]) j += 1;
      else {
        t.push(sa.t[i]);
        oA.push(sa.o[i]);
        oB.push(sb.o[j]);
        spread.push(Math.log(sa.c[i]) - Math.log(sb.c[j]));
        i += 1;
        j += 1;
      }
    }
    return {
      label: `${a}/${b}`,
      t: Float64Array.from(t),
      oA: Float64Array.from(oA),
      oB: Float64Array.from(oB),
      spread: Float64Array.from(spread),
    };
  });
}

function pairTrade(p: PairSeries, side: Side, e: number, x: number): Trade {
  const rA = p.oA[x] / p.oA[e] - 1;
  const rB = p.oB[x] / p.oB[e] - 1;
  return {
    symbol: p.label,
    side,
    entryMs: p.t[e],
    exitMs: p.t[x],
    grossBps: (side * (rA - rB) * 10_000) / 2,
  };
}

const PAIR_MAX_BARS = 72;

function pairsCell(lookback: number, z0: number): Cell {
  return {
    id: `F6-N${lookback}-z${z0}`,
    family: 'F6',
    description: `Pares (5): spread ln A − ln B con |z| > ${z0} sobre ${lookback} h; salida al cruzar 0 o a las 72 h`,
    roundTripBps: COST_DEFAULT,
    blockDays: 7,
    control: {
      kind: 'custom',
      generate(data, run, random) {
        const out: Trade[] = [];
        for (const trade of run.trades) {
          const [a, b] = trade.symbol.split('/');
          const p = pairSeries(data, a, b);
          if (!p || p.t.length < 2) continue;
          const holding = trade.exitMs - trade.entryMs;
          for (let draw = 0; draw < 50; draw += 1) {
            const e = Math.floor(random() * p.t.length);
            const x = lowerBound(p.t, p.t[e] + holding);
            if (x >= p.t.length || p.t[x] !== p.t[e] + holding) continue;
            out.push(pairTrade(p, trade.side, e, x));
            break;
          }
        }
        return out;
      },
    },
    run(data) {
      const trades: Trade[] = [];
      for (const [a, b] of PAIRS) {
        const p = pairSeries(data, a, b);
        if (!p) continue;
        const n = p.t.length;
        const sums = prefixSums(p.spread);
        const z = new Float64Array(n).fill(Number.NaN);
        for (let i = lookback - 1; i < n; i += 1) {
          const sd = windowStd(sums, i - lookback + 1, i + 1);
          if (sd > 0) z[i] = (p.spread[i] - windowMean(sums, i - lookback + 1, i + 1)) / sd;
        }
        let i = 0;
        while (i < n - 1) {
          const side: 0 | Side = z[i] > z0 ? -1 : z[i] < -z0 ? 1 : 0;
          if (side === 0) {
            i += 1;
            continue;
          }
          const e = i + 1;
          if (p.t[e] !== p.t[i] + HOUR_MS) {
            i += 1;
            continue;
          }
          let x = -1;
          for (let k = e; k < n - 1; k += 1) {
            const crossed = side === -1 ? z[k] <= 0 : z[k] >= 0;
            if (k + 1 - e >= PAIR_MAX_BARS || crossed) {
              x = k + 1;
              break;
            }
          }
          if (x < 0) break;
          trades.push(pairTrade(p, side, e, x));
          i = x;
        }
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F7 premium index

function premiumCell(z0: number, holdBars: number): Cell {
  return {
    id: `F7-z${z0}-H${holdBars}`,
    family: 'F7',
    description: `Prima horaria del perpetuo con |z| > ${z0} (168 h): en contra, mantener ${holdBars} h`,
    roundTripBps: COST_DEFAULT,
    blockDays: 1,
    control: matched('1h', true),
    run(data) {
      const trades: Trade[] = [];
      for (const perp of available(data, U12, '1h')) {
        const premium = data.premium(perp.symbol);
        if (!premium || premium.t.length < 168) continue;
        const sums = prefixSums(premium.c);
        const end = lastTime(perp);
        let freeFrom = Number.NEGATIVE_INFINITY;
        for (let i = 167; i < premium.t.length; i += 1) {
          const sd = windowStd(sums, i - 167, i + 1);
          if (!(sd > 0)) continue;
          const z = (premium.c[i] - windowMean(sums, i - 167, i + 1)) / sd;
          const side: 0 | Side = z > z0 ? -1 : z < -z0 ? 1 : 0;
          if (side === 0) continue;
          const decided = premium.t[i];
          if (decided < freeFrom) continue;
          const entryMs = decided + HOUR_MS;
          const exitMs = entryMs + holdBars * HOUR_MS;
          if (exitMs > end) break;
          const trade = tradeAt(perp, side, entryMs, exitMs);
          if (!trade) continue;
          trades.push(trade);
          freeFrom = exitMs;
        }
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F8 volume spike

/** Median of v[i−window..i−1] for every i ≥ window (NaN before). */
export function trailingMedian(values: Float64Array, window: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n).fill(Number.NaN);
  if (n <= window) return out;
  const sorted = Array.from(values.subarray(0, window)).sort((a, b) => a - b);
  const insert = (x: number): void => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    sorted.splice(lo, 0, x);
  };
  const remove = (x: number): void => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    sorted.splice(lo, 1);
  };
  for (let i = window; i < n; i += 1) {
    const half = window / 2;
    out[i] = window % 2 === 0 ? (sorted[half - 1] + sorted[half]) / 2 : sorted[Math.floor(half)];
    remove(values[i - window]);
    insert(values[i]);
  }
  return out;
}

function volumeSpikeCell(multiple: number, mode: 'cont' | 'rev'): Cell {
  return {
    id: `F8-m${multiple}-${mode}`,
    family: 'F8',
    description: `Volumen 1 h > ${multiple} × mediana de 168 h: ${mode === 'cont' ? 'continuación' : 'reversión'} 4 h`,
    roundTripBps: COST_DEFAULT,
    blockDays: 1,
    control: matched('1h', true),
    run(data) {
      const trades: Trade[] = [];
      for (const s of available(data, U12, '1h')) {
        const med = data.memo(`median168:${s.symbol}`, () => trailingMedian(s.v, 168));
        const signal: Signal = (i) => {
          if (!(med[i] > 0) || !(s.v[i] > multiple * med[i])) return 0;
          const d = sign(s.c[i] - s.o[i]);
          if (d === 0) return 0;
          return mode === 'cont' ? d : d === 1 ? -1 : 1;
        };
        trades.push(...scanFixed(s, 4, signal, 168));
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F9 wick rejection

function wickCell(k: number, holdBars: number): Cell {
  return {
    id: `F9-k${k}-H${holdBars}`,
    family: 'F9',
    description: `Mecha ≥ 60 % del rango y rango ≥ ${k} × ATR24: en contra de la mecha, mantener ${holdBars} h`,
    roundTripBps: COST_DEFAULT,
    blockDays: 1,
    control: matched('1h', true),
    run(data) {
      const trades: Trade[] = [];
      for (const s of available(data, U12, '1h')) {
        const n = s.c.length;
        const tr = new Float64Array(n);
        for (let i = 0; i < n; i += 1) {
          const range = s.h[i] - s.l[i];
          tr[i] =
            i === 0
              ? range
              : Math.max(range, Math.abs(s.h[i] - s.c[i - 1]), Math.abs(s.l[i] - s.c[i - 1]));
        }
        const sums = prefixSums(tr);
        const signal: Signal = (i) => {
          const range = s.h[i] - s.l[i];
          if (!(range > 0)) return 0;
          const atr = windowMean(sums, i - 24, i);
          if (!(range >= k * atr)) return 0;
          const lower = Math.min(s.o[i], s.c[i]) - s.l[i];
          const upper = s.h[i] - Math.max(s.o[i], s.c[i]);
          if (lower / range >= 0.6) return 1;
          if (upper / range >= 0.6) return -1;
          return 0;
        };
        trades.push(...scanFixed(s, holdBars, signal, 25));
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F10 weekend

function weekendCell(holdHours: number): Cell {
  return {
    id: `F10-H${holdHours}`,
    family: 'F10',
    description: `Desvanecer el movimiento vie 21:00 → dom 23:00 UTC, mantener ${holdHours} h`,
    roundTripBps: COST_DEFAULT,
    blockDays: 7,
    control: matched('1h', false),
    run(data) {
      const trades: Trade[] = [];
      for (const s of available(data, U12, '1h')) {
        const firstDay = Math.floor(s.t[0] / DAY_MS);
        const lastDay = Math.floor(lastTime(s) / DAY_MS);
        for (let d = firstDay; d <= lastDay; d += 1) {
          if (utcWeekday(d * DAY_MS) !== 0) continue;
          const entryMs = d * DAY_MS + 23 * HOUR_MS;
          const b1 = indexAt(s, entryMs - HOUR_MS);
          const b0 = indexAt(s, entryMs - 51 * HOUR_MS);
          if (b1 < 0 || b0 < 0) continue;
          const move = s.c[b1] / s.c[b0] - 1;
          const side: 0 | Side = move > 0 ? -1 : move < 0 ? 1 : 0;
          if (side === 0) continue;
          const trade = tradeAt(s, side, entryMs, entryMs + holdHours * HOUR_MS);
          if (trade) trades.push(trade);
        }
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F11 / F12 cross-sectional

interface XsScore {
  readonly symbol: string;
  readonly score: number;
  /** Basis of inverse weighting (volatility); 1 for equal weights. */
  readonly vol: number;
}

interface XsSpec {
  readonly label: string;
  readonly holdDays: number;
  readonly weighting: 'equal' | 'invvol';
  isRebalanceDay(dayMs: number): boolean;
  /** Score of a symbol at rebalance day `dayMs` from daily bars before it (undefined = ineligible). */
  score(series: Series, dayMs: number): XsScore | undefined;
}

const XS_K = 3;
const XS_MIN_ELIGIBLE = 6;

/** Long the 3 lowest scores, short the 3 highest; `random` replaces scores (controls). */
export function runCrossSectional(data: Dataset, spec: XsSpec, random?: () => number): CellRun {
  const series = available(data, U12, '1d');
  if (series.length === 0) return { trades: [], avgTurnover: 1 };
  const { first, last } = dayRangeOf(data, series);
  const trades: Trade[] = [];
  const turnovers: number[] = [];
  let previous = new Map<string, number>();
  for (let d = first; d <= last; d += 1) {
    const dayMs = d * DAY_MS;
    if (!spec.isRebalanceDay(dayMs)) continue;
    const exitMs = dayMs + spec.holdDays * DAY_MS;
    if (exitMs > data.endMs - DAY_MS) break;
    const eligible: { score: XsScore; series: Series; e: number }[] = [];
    for (const s of series) {
      const score = spec.score(s, dayMs);
      const e = indexAt(s, dayMs);
      if (!score || e < 0) continue;
      eligible.push({ score, series: s, e });
    }
    if (eligible.length < XS_MIN_ELIGIBLE) continue;
    const keyed = eligible.map((x) => ({ ...x, key: random ? random() : x.score.score }));
    keyed.sort((a, b) => a.key - b.key || a.series.symbol.localeCompare(b.series.symbol));
    const longs = keyed.slice(0, XS_K);
    const shorts = keyed.slice(-XS_K);
    const weights = new Map<string, number>();
    const assign = (leg: typeof keyed, signed: 1 | -1): void => {
      const basis = leg.map((x) => (spec.weighting === 'invvol' ? 1 / x.score.vol : 1));
      const total = basis.reduce((a, b) => a + b, 0);
      leg.forEach((x, i) => weights.set(x.series.symbol, (signed * 0.5 * basis[i]) / total));
    };
    assign(longs, 1);
    assign(shorts, -1);
    let gross = 0;
    let complete = true;
    for (const x of [...longs, ...shorts]) {
      const xi = indexAt(x.series, exitMs);
      if (xi < 0) {
        complete = false;
        break;
      }
      gross += (weights.get(x.series.symbol) ?? 0) * (x.series.o[xi] / x.series.o[x.e] - 1);
    }
    if (!complete) {
      previous = new Map();
      continue;
    }
    let turnover = 0;
    const names = new Set([...weights.keys(), ...previous.keys()]);
    for (const name of names)
      turnover += Math.abs((weights.get(name) ?? 0) - (previous.get(name) ?? 0));
    turnovers.push(turnover / 2);
    previous = weights;
    trades.push({ symbol: spec.label, side: 1, entryMs: dayMs, exitMs, grossBps: gross * 10_000 });
    // Next rebalance cannot start before this basket is closed.
    d += spec.holdDays - 1;
  }
  const avgTurnover =
    turnovers.length === 0 ? 1 : turnovers.reduce((a, b) => a + b, 0) / turnovers.length;
  return { trades, avgTurnover };
}

function dailyCloses(series: Series, dayMs: number, count: number): number[] | undefined {
  // Closes of the `count` daily bars opening at dayMs − count·DAY … dayMs − DAY.
  const out: number[] = [];
  for (let k = count; k >= 1; k -= 1) {
    const i = indexAt(series, dayMs - k * DAY_MS);
    if (i < 0) return undefined;
    out.push(series.c[i]);
  }
  return out;
}

function xsCell(id: string, family: string, description: string, spec: XsSpec): Cell {
  return {
    id,
    family,
    description,
    roundTripBps: COST_DEFAULT,
    blockDays: 7,
    costScalesWithTurnover: true,
    control: {
      kind: 'custom',
      generate: (data, _run, random) => runCrossSectional(data, spec, random).trades,
    },
    run: (data) => runCrossSectional(data, spec),
  };
}

function lowVolCell(lookback: number, weighting: 'equal' | 'invvol'): Cell {
  return xsCell(
    `F11-L${lookback}-${weighting === 'equal' ? 'eq' : 'iv'}`,
    'F11',
    `Lunes: comprar las 3 de menor vol (${lookback} d) y vender las 3 de mayor, ${weighting === 'equal' ? 'igual peso' : 'peso inverso a la vol'}, 7 d`,
    {
      label: 'lowvol',
      holdDays: 7,
      weighting,
      isRebalanceDay: (dayMs) => utcWeekday(dayMs) === 1,
      score(series, dayMs) {
        // Daily log returns of the L days before dayMs; a day missing from the archive
        // (incomplete 1h bucket) drops only its own return. Needs ≥ 90 % of the L returns
        // and the symbol listed L + 1 days before.
        if (series.t[0] > dayMs - (lookback + 1) * DAY_MS) return undefined;
        const rets: number[] = [];
        for (let k = lookback; k >= 1; k -= 1) {
          const a = indexAt(series, dayMs - (k + 1) * DAY_MS);
          const b = indexAt(series, dayMs - k * DAY_MS);
          if (a >= 0 && b >= 0) rets.push(Math.log(series.c[b] / series.c[a]));
        }
        if (rets.length < 0.9 * lookback) return undefined;
        const vol = sampleStd(rets);
        if (!(vol > 0)) return undefined;
        return { symbol: series.symbol, score: vol, vol };
      },
    },
  );
}

function shortReversalCell(lookback: number, holdDays: number): Cell {
  return xsCell(
    `F12-L${lookback}-H${holdDays}`,
    'F12',
    `Cada ${holdDays} d: comprar las 3 peores de ${lookback} d y vender las 3 mejores, mantener ${holdDays} d`,
    {
      label: 'xsrev',
      holdDays,
      weighting: 'equal',
      isRebalanceDay: (dayMs) => Math.floor(dayMs / DAY_MS) % holdDays === 0,
      score(series, dayMs) {
        const closes = dailyCloses(series, dayMs, lookback + 1);
        if (!closes) return undefined;
        return { symbol: series.symbol, score: closes[closes.length - 1] / closes[0] - 1, vol: 1 };
      },
    },
  );
}

// ---------------------------------------------------------------- F13 ADX range reversion

/** Wilder ADX(period); NaN until defined. */
export function adx(series: Series, period = 14): Float64Array {
  const n = series.c.length;
  const out = new Float64Array(n).fill(Number.NaN);
  if (n < 2 * period + 1) return out;
  const tr = new Float64Array(n);
  const plus = new Float64Array(n);
  const minus = new Float64Array(n);
  for (let i = 1; i < n; i += 1) {
    const up = series.h[i] - series.h[i - 1];
    const down = series.l[i - 1] - series.l[i];
    plus[i] = up > down && up > 0 ? up : 0;
    minus[i] = down > up && down > 0 ? down : 0;
    tr[i] = Math.max(
      series.h[i] - series.l[i],
      Math.abs(series.h[i] - series.c[i - 1]),
      Math.abs(series.l[i] - series.c[i - 1]),
    );
  }
  let sTr = 0;
  let sPlus = 0;
  let sMinus = 0;
  for (let i = 1; i <= period; i += 1) {
    sTr += tr[i];
    sPlus += plus[i];
    sMinus += minus[i];
  }
  const dx = new Float64Array(n).fill(Number.NaN);
  const dxAt = (): number => {
    if (!(sTr > 0)) return 0;
    const pdi = (100 * sPlus) / sTr;
    const mdi = (100 * sMinus) / sTr;
    return pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
  };
  dx[period] = dxAt();
  for (let i = period + 1; i < n; i += 1) {
    sTr = sTr - sTr / period + tr[i];
    sPlus = sPlus - sPlus / period + plus[i];
    sMinus = sMinus - sMinus / period + minus[i];
    dx[i] = dxAt();
  }
  let seed = 0;
  for (let i = period; i < 2 * period; i += 1) seed += dx[i];
  out[2 * period - 1] = seed / period;
  for (let i = 2 * period; i < n; i += 1) out[i] = (out[i - 1] * (period - 1) + dx[i]) / period;
  return out;
}

function adxRangeCell(threshold: number, bandSd: number): Cell {
  return {
    id: `F13-a${threshold}-b${bandSd}`,
    family: 'F13',
    description: `ADX14 < ${threshold} y cierre fuera de Bollinger(20, ${bandSd}): en contra hasta la media (máx. 24 h)`,
    roundTripBps: COST_DEFAULT,
    blockDays: 7,
    control: matched('1h', true),
    run(data) {
      const trades: Trade[] = [];
      for (const s of available(data, U12, '1h')) {
        const a = data.memo(`adx14:${s.symbol}`, () => adx(s, 14));
        const { mid, sd } = data.memo(`bb20:${s.symbol}`, () => bollinger(s, 20));
        const signal: Signal = (i) => {
          if (!(a[i] < threshold) || !Number.isFinite(sd[i])) return 0;
          if (s.c[i] > mid[i] + bandSd * sd[i]) return -1;
          if (s.c[i] < mid[i] - bandSd * sd[i]) return 1;
          return 0;
        };
        const exitWhen = (k: number, side: Side): boolean =>
          side === -1 ? s.c[k] <= mid[k] : s.c[k] >= mid[k];
        trades.push(...scanVariable(s, 24, signal, exitWhen, 27));
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F14 1m micro-reversal

function microReversalCell(k: number, holdMinutes: number): Cell {
  return {
    id: `F14-k${k}-H${holdMinutes}`,
    family: 'F14',
    description: `Vela de 1 min ≥ ${k} σ (60 min) con volumen ≥ 3 × media: en contra ${holdMinutes} min (BTC, ETH)`,
    roundTripBps: COST_SHORT,
    makerRoundTripBps: MAKER_SHORT,
    blockDays: 1,
    control: matched('1m', true),
    run(data) {
      const trades: Trade[] = [];
      for (const s of available(data, F14_SYMBOLS, '1m')) {
        const { r1, sums } = zInputs(data, s, '1m');
        const vSums = data.memo(`vsum1m:${s.symbol}`, () => prefixSums(s.v));
        const signal: Signal = (i) => {
          const sigma = windowStd(sums, i - 60, i);
          if (!(sigma > 0) || !(Math.abs(r1[i]) >= k * sigma)) return 0;
          if (!(s.v[i] >= 3 * windowMean(vSums, i - 60, i))) return 0;
          return r1[i] > 0 ? -1 : 1;
        };
        trades.push(...scanFixed(s, holdMinutes, signal, 61));
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- F15 intraday continuation

function intradayContinuationCell(hours: number, k: number): Cell {
  return {
    id: `F15-N${hours}-k${k}`,
    family: 'F15',
    description: `Movimiento 00:00 → ${hours}:00 UTC ≥ ${k} σ (30 d): seguirlo hasta el final del día`,
    roundTripBps: COST_DEFAULT,
    blockDays: 1,
    control: matched('1h', true),
    run(data) {
      const trades: Trade[] = [];
      for (const s of available(data, U12, '1h')) {
        const firstDay = Math.floor(s.t[0] / DAY_MS);
        const lastDay = Math.floor(lastTime(s) / DAY_MS);
        const moves = new Map<number, number>();
        for (let d = firstDay; d <= lastDay; d += 1) {
          const o = indexAt(s, d * DAY_MS);
          const c = indexAt(s, d * DAY_MS + (hours - 1) * HOUR_MS);
          if (o >= 0 && c >= 0) moves.set(d, s.c[c] / s.o[o] - 1);
        }
        for (let d = firstDay; d <= lastDay; d += 1) {
          const move = moves.get(d);
          if (move === undefined) continue;
          const history: number[] = [];
          for (let j = d - 30; j < d; j += 1) {
            const m = moves.get(j);
            if (m !== undefined) history.push(m);
          }
          if (history.length < 20) continue;
          const sigma = sampleStd(history);
          if (!(sigma > 0) || !(Math.abs(move) >= k * sigma)) continue;
          const trade = tradeAt(
            s,
            move > 0 ? 1 : -1,
            d * DAY_MS + hours * HOUR_MS,
            (d + 1) * DAY_MS,
          );
          if (trade) trades.push(trade);
        }
      }
      return { trades };
    },
  };
}

// ---------------------------------------------------------------- the declared grid

export const CELLS: readonly Cell[] = [
  hourOfDayCell(180),
  hourOfDayCell(365),
  dayOfWeekCell(26),
  dayOfWeekCell(52),
  fundingCell('pre', 1),
  fundingCell('pre', 2),
  fundingCell('post', 1),
  fundingCell('post', 2),
  openingRangeCell(1),
  openingRangeCell(2),
  openingRangeCell(4),
  squeezeCell('1h', 6),
  squeezeCell('1h', 24),
  squeezeCell('4h', 6),
  squeezeCell('4h', 18),
  btcLeadCell(2, 3),
  btcLeadCell(2, 12),
  btcLeadCell(3, 3),
  btcLeadCell(3, 12),
  pairsCell(72, 2),
  pairsCell(72, 3),
  pairsCell(168, 2),
  pairsCell(168, 3),
  premiumCell(2, 4),
  premiumCell(2, 8),
  premiumCell(3, 4),
  premiumCell(3, 8),
  volumeSpikeCell(3, 'cont'),
  volumeSpikeCell(3, 'rev'),
  volumeSpikeCell(5, 'cont'),
  volumeSpikeCell(5, 'rev'),
  wickCell(1.5, 4),
  wickCell(1.5, 12),
  wickCell(2.5, 4),
  wickCell(2.5, 12),
  weekendCell(24),
  weekendCell(72),
  lowVolCell(30, 'equal'),
  lowVolCell(30, 'invvol'),
  lowVolCell(90, 'equal'),
  lowVolCell(90, 'invvol'),
  shortReversalCell(1, 1),
  shortReversalCell(1, 3),
  shortReversalCell(3, 1),
  shortReversalCell(3, 3),
  adxRangeCell(20, 2),
  adxRangeCell(20, 2.5),
  adxRangeCell(25, 2),
  adxRangeCell(25, 2.5),
  microReversalCell(4, 5),
  microReversalCell(4, 15),
  microReversalCell(6, 5),
  microReversalCell(6, 15),
  intradayContinuationCell(4, 0.5),
  intradayContinuationCell(4, 1),
  intradayContinuationCell(8, 0.5),
  intradayContinuationCell(8, 1),
];

/** Number of pre-registered cells (Holm denominator). */
export const DECLARED_CELLS = 57;

/** Which bar intervals / extra data a family needs (to load only what a run uses). */
export const FAMILY_NEEDS: Record<string, readonly ('1m' | '5m' | '1h' | 'premium' | 'funding')[]> =
  {
    F1: ['1h'],
    F2: ['1h', 'funding'],
    F3: ['1h'],
    F4: ['1h'],
    F5: ['5m'],
    F6: ['1h'],
    F7: ['1h', 'premium'],
    F8: ['1h'],
    F9: ['1h'],
    F10: ['1h'],
    F11: ['1h'],
    F12: ['1h'],
    F13: ['1h'],
    F14: ['1m'],
    F15: ['1h'],
  };
