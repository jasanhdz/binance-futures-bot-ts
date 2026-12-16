/**
 * Control signals for "does the signal beat chance?" (docs/RESEARCH.md criterion 4).
 *
 * - RANDOM_SIDE: same timestamps, side drawn at random. Evaluated exactly by averaging the
 *   outcome of both sides for each signal (the expectation over the coin flip).
 * - TIME_SHIFT: same side, timestamp shifted by each of `shiftsMs` (default ±30/±60 min).
 * - RANDOM_TIME: same symbol and side, `draws` random timestamps in the same UTC hour of
 *   day on random days that have data (seeded).
 *
 * Each control is built per signal (`controlsFor`) so a paired difference signal − control
 * can be bootstrapped by day.
 */
import { seededRandom } from '../lib/stats';
import { type Signal } from './signal';

export type BaselineKind = 'RANDOM_SIDE' | 'TIME_SHIFT' | 'RANDOM_TIME';

export const DEFAULT_SHIFTS_MS = [-3_600_000, -1_800_000, 1_800_000, 3_600_000];

export function controlsFor(
  signal: Signal,
  kind: BaselineKind,
  options: {
    random: () => number;
    shiftsMs?: readonly number[];
    draws?: number;
    /** UTC days (`YYYY-MM-DD`) with data for this symbol (RANDOM_TIME). */
    days?: readonly string[];
  },
): Signal[] {
  const strip = (s: Signal, id: string, ts: number, side = s.side): Signal => ({
    id,
    source: kind,
    symbol: s.symbol,
    ts,
    side,
    // Relative geometry carried over so stop/target exits are comparable.
    ...(s.stopBps !== undefined ? { stopBps: s.stopBps } : {}),
    ...(s.targetBps !== undefined ? { targetBps: s.targetBps } : {}),
    ...geometryAsBps(s),
  });
  switch (kind) {
    case 'RANDOM_SIDE':
      return [
        strip(signal, `${signal.id}/long`, signal.ts, 'LONG'),
        strip(signal, `${signal.id}/short`, signal.ts, 'SHORT'),
      ];
    case 'TIME_SHIFT':
      return (options.shiftsMs ?? DEFAULT_SHIFTS_MS).map((shift) =>
        strip(signal, `${signal.id}/shift${shift / 60_000}m`, signal.ts + shift),
      );
    case 'RANDOM_TIME': {
      const days = options.days ?? [];
      if (days.length === 0) return [];
      const hourStart = signal.ts - (signal.ts % 3_600_000);
      const offsetInDay = hourStart % 86_400_000;
      return Array.from({ length: options.draws ?? 5 }, (_, draw) => {
        const day = days[Math.floor(options.random() * days.length)];
        const ts =
          Date.parse(`${day}T00:00:00Z`) + offsetInDay + Math.floor(options.random() * 3_600_000);
        return strip(signal, `${signal.id}/rt${draw}`, ts);
      });
    }
  }
}

/**
 * Converts absolute stop/target prices into bps from `entryRef`, so a control placed at
 * another time or side keeps the same risk/reward geometry instead of a nonsensical
 * absolute price.
 */
export function geometryAsBps(signal: Signal): { stopBps?: number; targetBps?: number } {
  if (signal.entryRef === undefined) return {};
  const out: { stopBps?: number; targetBps?: number } = {};
  if (signal.stopPrice !== undefined) {
    out.stopBps = Math.abs((signal.entryRef - signal.stopPrice) / signal.entryRef) * 10_000;
  }
  if (signal.targetPrice !== undefined) {
    out.targetBps = Math.abs((signal.targetPrice - signal.entryRef) / signal.entryRef) * 10_000;
  }
  return out;
}

export function seededControls(
  signals: readonly Signal[],
  kind: BaselineKind,
  seed: number,
  daysBySymbol: ReadonlyMap<string, readonly string[]>,
  draws = 5,
  shiftsMs: readonly number[] = DEFAULT_SHIFTS_MS,
): Map<string, Signal[]> {
  const random = seededRandom(seed);
  const out = new Map<string, Signal[]>();
  for (const signal of signals) {
    out.set(
      signal.id,
      controlsFor(signal, kind, {
        random,
        draws,
        shiftsMs,
        days: daysBySymbol.get(signal.symbol),
      }),
    );
  }
  return out;
}
