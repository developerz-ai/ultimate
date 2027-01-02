// `flake-hunt-close.ts`: what an issue's own comments count for, and what a green hunt says there or
// closes. One hunt is not enough, anything said after it starts the two again, and a pass is believed
// of the workflow alone.

import { describe, expect, test } from 'bun:test';
import { answersTo, historyOf, orderTable, SAW_FAIL } from './flake-hunt-close';
import { issuesFor } from './flake-hunt-file';
import type { Replay } from './flake-hunt-replay';

const ordersOf = (...seeds: readonly number[]): Replay['orders'] =>
  seeds.map((seed, at) => ({ suite: 'unit', round: at + 1, seed }));

const replay = (over: Partial<Replay> = {}): Replay => ({
  number: 7,
  title: 'flake: packages/a.test.ts > a',
  mark: 'as read',
  suite: 'unit',
  file: 'packages/a.test.ts',
  test: 'a',
  orders: ordersOf(1, 2, 3, 4),
  recorded: [90, 91],
  passedBefore: false,
  red: [],
  unread: [],
  ...over,
});

const bot = (body: string) => ({ author: 'github-actions', body });
const failure = (...seeds: readonly number[]): string =>
  `${SAW_FAIL} in https://example.test/run/1.\n\n${orderTable(ordersOf(...seeds))}`;
/** What green hunt `hunt` really writes on the issue, read back by the next one. */
const passOf = (hunt: number | undefined, over: Partial<Replay> = {}): string =>
  answersTo([replay(over)], 'https://example.test/run/1', hunt)[0]?.body ?? '';
const passedBefore = (
  hunt: number | undefined,
  ...said: readonly { author: string; body: string }[]
) => historyOf(failure(90), said, hunt).passedBefore;

describe('unit · flake-hunt · an open issue whose test is green', () => {
  test('a first green hunt is said on the issue, which stays open', () => {
    const [said] = answersTo([replay()], 'https://example.test/run/2', 57);
    expect(said).toMatchObject({ number: 7, mark: 'as read', close: false });
    for (const needle of ['hunt 57.', 'https://example.test/run/2', '90, 91', '| unit | 4 | 4 |'])
      expect(said?.body).toContain(needle);
  });

  test('the second in a row closes it, with the seeds as evidence', () => {
    const said = [bot(failure(91)), bot(passOf(1))];
    const history = historyOf(failure(90), said, 2);
    expect(history).toEqual({ recorded: [90, 91], passedBefore: true });
    const [answer] = answersTo([replay(history)], undefined, 2);
    expect(answer?.close).toBe(true);
    expect(answer?.body).toContain('two in a row close an issue');
    expect(answer?.body).toContain('(90, 91)');
  });

  // A hunt with a lost round, or a recorded seed nobody could replay, writes nothing on the issue.
  test('a hunt between the two that could not say it passed starts them again', () => {
    expect(passedBefore(58, bot(passOf(57)))).toBe(true);
    expect(passedBefore(59, bot(passOf(57)))).toBe(false);
    expect(passedBefore(60, bot(passOf(57)), bot(passOf(59)))).toBe(true);
    // The dot after the number: hunt 5 did not pass because hunt 57 did.
    expect(passedBefore(6, bot(passOf(57)))).toBe(false);
  });

  test('the same hunt run again is no second one, and a run with no number follows none', () => {
    expect(passedBefore(57, bot(passOf(57)))).toBe(false);
    expect(passedBefore(undefined, bot(passOf(undefined)))).toBe(false);
    expect(passedBefore(1, bot(passOf(undefined)))).toBe(false);
  });

  test('a recorded seed that is still red is said, with what failed, and closes nothing', () => {
    const red = [{ seed: 91, excerpt: 'Expected: 1' }];
    const [said] = answersTo([replay({ passedBefore: true, red })], undefined, 2);
    expect(said?.close).toBe(false);
    expect(said?.body).toContain('Expected: 1');
    expect(said?.body).toContain('bun test ./packages/a.test.ts --randomize --seed=91');
    // The next hunt reads it as the failure it is.
    const read = historyOf(failure(90), [bot(passOf(1)), bot(said?.body ?? '')], 2);
    expect(read).toEqual({ recorded: [90, 91], passedBefore: false });
  });

  test('a recorded seed with no answer leaves the issue as it is, whatever was said before', () => {
    expect(answersTo([replay({ passedBefore: true, unread: [90] })], undefined, 2)).toEqual([]);
  });
});

describe('unit · flake-hunt · what an issue says of its test', () => {
  test('anything said after the pass starts the two again: a failure, a close, a person', () => {
    const closing = bot(passOf(1, { passedBefore: true }));
    const person = { author: 'somebody', body: 'Still red on my machine.' };
    for (const last of [bot(failure(92)), closing, person])
      expect(passedBefore(2, bot(passOf(1)), last)).toBe(false);
    expect(passedBefore(2, person, bot(passOf(1)))).toBe(true);
  });

  test('a pass anybody else wrote counts for nothing; a failure does, whoever wrote it', () => {
    const said = [failure(93), passOf(1)].map((body) => ({ author: 'somebody', body }));
    expect(historyOf(failure(90), said, 2)).toEqual({ recorded: [90, 93], passedBefore: false });
  });

  test('a row in what a test printed is no seed of the issue', () => {
    const printed = { file: 'packages/a.test.ts', test: 'a', excerpt: 'got\n| unit | 1 | 77 |' };
    const round = { suite: 'unit', seed: 90, round: 1, ok: false, failures: [printed] } as const;
    const rest = { passed: [], findings: [], rerun: 'R', tail: '' };
    const [filed] = issuesFor([{ ...round, ...rest }], undefined);
    const red = [{ seed: 91, excerpt: '| live | replay | 78 |' }];
    const [told] = answersTo([replay({ red })], undefined);
    expect(filed?.body).toContain('| unit | 1 | 77 |');
    expect(told?.body).toContain('| live | replay | 78 |');
    const { recorded } = historyOf(filed?.body ?? '', [bot(told?.body ?? '')]);
    expect(recorded).toEqual([90, 91]);
  });

  test('an issue filed by hand records no seed', () => {
    expect(historyOf('It fails now and then, seed 12.', [], 2)).toEqual({
      recorded: [],
      passedBefore: false,
    });
  });
});
