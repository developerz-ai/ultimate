// `flake-hunt-close.ts`: what an issue's own comments count for, and what a green hunt says there or
// closes. One hunt is not enough, a failure starts the count again, and a pass is believed of the
// workflow alone.

import { describe, expect, test } from 'bun:test';
import { answersTo, historyOf, ORDERS_TO_CLOSE, orderTable, SAW_FAIL } from './flake-hunt-close';
import { issuesFor } from './flake-hunt-file';
import type { Replay } from './flake-hunt-replay';

const ordersOf = (...seeds: readonly number[]): Replay['orders'] =>
  seeds.map((seed, at) => ({ suite: 'unit', round: at + 1, seed }));

const replay = (over: Partial<Replay> = {}): Replay => ({
  number: 7,
  title: 'flake: packages/a.test.ts > a',
  suite: 'unit',
  file: 'packages/a.test.ts',
  test: 'a',
  orders: ordersOf(1, 2, 3, 4),
  recorded: [90, 91],
  passedSince: [],
  red: [],
  unread: [],
  ...over,
});

const bot = (body: string) => ({ author: 'github-actions', body });
const failure = (...seeds: readonly number[]): string =>
  `${SAW_FAIL} in https://example.test/run/1.\n\n${orderTable(ordersOf(...seeds))}`;
/** What green hunt `hunt` really writes on the issue, read back by the next one. */
const passNote = (over: Partial<Replay> = {}, hunt = 1): string =>
  answersTo([replay(over)], 'https://example.test/run/1', hunt).noted[0]?.body ?? '';

describe('unit · flake-hunt · an open issue whose test is green', () => {
  test('a first green hunt is said on the issue, which stays open', () => {
    const { resolved, noted } = answersTo([replay()], 'https://example.test/run/2');
    expect(resolved).toEqual([]);
    expect(noted[0]?.title).toBe('flake: packages/a.test.ts > a');
    for (const needle of ['https://example.test/run/2', '90, 91', '| unit | 4 | 4 |', '4 of the 8'])
      expect(noted[0]?.body).toContain(needle);
  });

  test('the second in a row closes it, with both the count and the seeds as evidence', () => {
    const said = [bot(failure(91)), bot(passNote())];
    const { recorded, passedSince } = historyOf(failure(90), said, 2);
    expect({ recorded, passedSince }).toEqual({ recorded: [90, 91], passedSince: [1, 2, 3, 4] });
    const next = replay({ recorded, passedSince, orders: ordersOf(5, 6, 7, 8) });
    const { resolved, noted } = answersTo([next], undefined);
    expect(noted).toEqual([]);
    expect(resolved[0]?.body).toContain(`${ORDERS_TO_CLOSE} orders since it last failed`);
    expect(resolved[0]?.body).toContain('(90, 91)');
  });

  // A hunt with a lost round, or a recorded seed nobody could replay, writes nothing on the issue.
  test('a hunt between the two that could not say it passed starts the count again', () => {
    const first = bot(passNote());
    expect(historyOf(failure(90), [first], 3).passedSince).toEqual([]);
    const third = bot(passNote({ orders: ordersOf(5, 6, 7, 8) }, 3));
    expect(historyOf(failure(90), [first, third], 4).passedSince).toEqual([5, 6, 7, 8]);
    // That hunt run again is the same one; a run that has no number follows none.
    expect(historyOf(failure(90), [first], 1).passedSince).toEqual([1, 2, 3, 4]);
    expect(historyOf(failure(90), [first]).passedSince).toEqual([]);
  });

  test('one order read twice is one order', () => {
    const again = replay({ passedSince: [1, 2, 3, 4] });
    expect(answersTo([again], undefined).resolved).toEqual([]);
  });

  test('a recorded seed that is still red is said, with what failed, and closes nothing', () => {
    const red = [{ seed: 91, excerpt: 'Expected: 1' }];
    const full = replay({ passedSince: [5, 6, 7, 8], red });
    const { resolved, noted } = answersTo([full], undefined);
    expect(resolved).toEqual([]);
    expect(noted[0]?.body).toContain('Expected: 1');
    expect(noted[0]?.body).toContain('bun test ./packages/a.test.ts --randomize --seed=91');
    // The next hunt reads it as the failure it is.
    const read = historyOf(failure(90), [bot(passNote()), bot(noted[0]?.body ?? '')], 2);
    expect(read).toEqual({ recorded: [90, 91], passedSince: [] });
  });

  test('a recorded seed with no answer leaves the issue as it is, whatever the count', () => {
    const open = replay({ passedSince: [5, 6, 7, 8], unread: [90] });
    expect(answersTo([open], undefined)).toEqual({ resolved: [], noted: [] });
  });
});

describe('unit · flake-hunt · what an issue says of its test', () => {
  test('a failure starts the count again, and so does a close somebody took back', () => {
    expect(historyOf(failure(90), [bot(passNote()), bot(failure(92))], 2)).toEqual({
      recorded: [90, 92],
      passedSince: [],
    });
    const closing = answersTo([replay({ passedSince: [5, 6, 7, 8] })], undefined).resolved[0]?.body;
    const closed = [bot(passNote()), bot(closing ?? '')];
    expect(historyOf(failure(90), closed, 2).passedSince).toEqual([]);
  });

  test('a pass anybody else wrote counts for nothing; a failure does, whoever wrote it', () => {
    const said = [passNote(), failure(93)].map((body) => ({ author: 'somebody', body }));
    expect(historyOf(failure(90), said.slice(0, 1), 2).passedSince).toEqual([]);
    expect(historyOf(failure(90), said, 2).recorded).toEqual([90, 93]);
  });

  test('a row in what a test printed is no seed of the issue', () => {
    const printed = { file: 'packages/a.test.ts', test: 'a', excerpt: 'got\n| unit | 1 | 77 |' };
    const round = { suite: 'unit', seed: 90, round: 1, ok: false, failures: [printed] } as const;
    const rest = { passed: [], findings: [], rerun: 'R', tail: '' };
    const [filed] = issuesFor([{ ...round, ...rest }], undefined);
    const red = [{ seed: 91, excerpt: '| live | replay | 78 |' }];
    const [told] = answersTo([replay({ red })], undefined).noted;
    expect(filed?.body).toContain('| unit | 1 | 77 |');
    expect(told?.body).toContain('| live | replay | 78 |');
    const { recorded } = historyOf(filed?.body ?? '', [bot(told?.body ?? '')]);
    expect(recorded).toEqual([90, 91]);
  });

  test('an issue filed by hand records no seed', () => {
    expect(historyOf('It fails now and then, seed 12.', [])).toEqual({
      recorded: [],
      passedSince: [],
    });
  });
});
