/**
 * Walk-forward helpers: train/test splits by calendar month and out-of-sample selection.
 *
 * Selection only ever looks at the train window of a split; the selected candidate's
 * returns in the following test window are what gets reported, and the test windows are
 * concatenated into one out-of-sample series.
 */

export interface Split {
  readonly trainFrom: string;
  readonly trainTo: string;
  readonly testFrom: string;
  readonly testTo: string;
}

function addMonths(month: string, count: number): string {
  const [year, m] = month.split('-').map(Number);
  const index = year * 12 + (m - 1) + count;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

function lastDayOfMonth(month: string): string {
  const [year, m] = month.split('-').map(Number);
  const day = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return `${month}-${String(day).padStart(2, '0')}`;
}

/**
 * Builds splits over months [`fromMonth`, `toMonth`]. `anchored` keeps the train start
 * fixed at `fromMonth`; otherwise the train window rolls with length `trainMonths`.
 * Test windows of `testMonths` follow each other without overlap; the last one may be
 * shorter if it would pass `toMonth`.
 */
export function walkForwardSplits(options: {
  fromMonth: string;
  toMonth: string;
  trainMonths: number;
  testMonths: number;
  anchored: boolean;
}): Split[] {
  const splits: Split[] = [];
  let testStart = addMonths(options.fromMonth, options.trainMonths);
  while (testStart <= options.toMonth) {
    let testEnd = addMonths(testStart, options.testMonths - 1);
    if (testEnd > options.toMonth) testEnd = options.toMonth;
    const trainStart = options.anchored
      ? options.fromMonth
      : addMonths(testStart, -options.trainMonths);
    splits.push({
      trainFrom: `${trainStart}-01`,
      trainTo: lastDayOfMonth(addMonths(testStart, -1)),
      testFrom: `${testStart}-01`,
      testTo: lastDayOfMonth(testEnd),
    });
    testStart = addMonths(testEnd, 1);
  }
  return splits;
}

export interface Candidate {
  readonly id: string;
  /** Daily returns keyed by UTC day. */
  readonly daily: ReadonlyMap<string, number>;
}

export interface WalkForwardStep {
  readonly split: Split;
  readonly selected: string;
  readonly trainScore: number;
  readonly testDays: number;
}

/**
 * For each split, picks the candidate with the best `score` over its train days and
 * appends its test-window returns to the out-of-sample series.
 */
export function walkForwardSelect(
  candidates: readonly Candidate[],
  splits: readonly Split[],
  score: (returns: readonly number[]) => number,
): { steps: WalkForwardStep[]; days: string[]; returns: number[] } {
  const steps: WalkForwardStep[] = [];
  const days: string[] = [];
  const returns: number[] = [];
  for (const split of splits) {
    let best: Candidate | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const candidate of candidates) {
      const train: number[] = [];
      for (const [day, value] of candidate.daily) {
        if (day >= split.trainFrom && day <= split.trainTo) train.push(value);
      }
      const value = score(train);
      if (Number.isFinite(value) && value > bestScore) {
        bestScore = value;
        best = candidate;
      }
    }
    if (!best) continue;
    const testDays = [...best.daily.keys()]
      .filter((day) => day >= split.testFrom && day <= split.testTo)
      .sort();
    for (const day of testDays) {
      days.push(day);
      returns.push(best.daily.get(day)!);
    }
    steps.push({ split, selected: best.id, trainScore: bestScore, testDays: testDays.length });
  }
  return { steps, days, returns };
}
