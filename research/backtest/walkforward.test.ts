import { describe, expect, it } from 'vitest';
import { walkForwardSelect, walkForwardSplits } from './walkforward';

describe('walk-forward splits', () => {
  it('builds anchored splits with non-overlapping test windows', () => {
    const splits = walkForwardSplits({
      fromMonth: '2020-01',
      toMonth: '2021-02',
      trainMonths: 12,
      testMonths: 6,
      anchored: true,
    });
    expect(splits).toEqual([
      {
        trainFrom: '2020-01-01',
        trainTo: '2020-12-31',
        testFrom: '2021-01-01',
        testTo: '2021-02-28',
      },
    ]);
  });

  it('rolls the train window when not anchored', () => {
    const splits = walkForwardSplits({
      fromMonth: '2020-01',
      toMonth: '2020-12',
      trainMonths: 6,
      testMonths: 3,
      anchored: false,
    });
    expect(splits.map((s) => [s.trainFrom, s.trainTo, s.testFrom, s.testTo])).toEqual([
      ['2020-01-01', '2020-06-30', '2020-07-01', '2020-09-30'],
      ['2020-04-01', '2020-09-30', '2020-10-01', '2020-12-31'],
    ]);
  });
});

describe('walk-forward selection', () => {
  it('selects on train data only and reports the following test window', () => {
    // A is great in train and terrible in test; B the opposite.
    const days = ['2020-01-01', '2020-01-02', '2020-02-01', '2020-02-02'];
    const a = new Map(days.map((d, i) => [d, i < 2 ? 0.01 : -0.05]));
    const b = new Map(days.map((d, i) => [d, i < 2 ? 0 : 0.05]));
    const result = walkForwardSelect(
      [
        { id: 'A', daily: a },
        { id: 'B', daily: b },
      ],
      [
        {
          trainFrom: '2020-01-01',
          trainTo: '2020-01-31',
          testFrom: '2020-02-01',
          testTo: '2020-02-29',
        },
      ],
      (returns) => returns.reduce((x, y) => x + y, 0),
    );
    expect(result.steps[0].selected).toBe('A');
    expect(result.returns).toEqual([-0.05, -0.05]);
    expect(result.days).toEqual(['2020-02-01', '2020-02-02']);
  });
});
