// `flake-hunt-verdict.ts`: when a flake issue closes with nobody asked. Its test has to stay quiet for
// 16 distinct orders of its own suite that ran to their end; an issue anybody but the hunt wrote in is
// never closed, however quiet its test.

import { describe, expect, test } from 'bun:test';
import type { Hunt } from './flake-hunt-history';
import type { HuntSuite, RoundDoc } from './flake-hunt-round';
import type { IssueNow } from './flake-hunt-verdict';
import { QUIET_ROUNDS, quietRounds, verdictOn } from './flake-hunt-verdict';

const FILE = 'packages/core/src/a.test.ts';
const TITLE = `flake: ${FILE} > a > adds`;
const FAILED = '2026-12-28T10:00:00Z';
const day = (n: number): string => new Date(Date.parse(FAILED) + n * 86_400_000).toISOString();

let seed = 0;
const round = (over: Partial<RoundDoc> = {}): RoundDoc => ({
  suite: 'unit',
  seed: ++seed,
  round: 1,
  ok: true,
  complete: true,
  failures: [],
  findings: [],
  rerun: '',
  tail: '',
  ...over,
});
const failing = round({ ok: false, failures: [{ file: FILE, test: 'a > adds', excerpt: '' }] });
/** `count` quiet rounds of `suite`, in one hunt `n` days after the failure. */
const hunt = (n: number, count: number, over: Partial<RoundDoc> = {}): Hunt => ({
  at: day(n),
  rounds: Array.from({ length: count }, () => round({ ...over, seed: ++seed })),
});
const month = (over: Partial<RoundDoc> = {}): Hunt[] =>
  [7, 14, 21, 28].map((n) => hunt(n, 4, over));

const HUNT = { login: 'github-actions', __typename: 'Bot' };
const filing = (suite: HuntSuite): string =>
  `| suite | round | seed |\n|---|---|---|\n| ${suite} | 1 | 9 |`;
const said = (over: object = {}) => ({
  createdAt: FAILED,
  body: filing('unit'),
  author: HUNT,
  editor: null,
  ...over,
});
const issue = (over: Partial<IssueNow> = {}, comments: readonly ReturnType<typeof said>[] = []) =>
  ({
    ...said(),
    state: 'OPEN',
    labels: { nodes: [{ name: 'flake-hunt' }] },
    comments: { totalCount: comments.length, nodes: comments },
    ...over,
  }) as IssueNow;
const kept = (now: IssueNow, hunts: readonly Hunt[] = month(), gone?: string): string => {
  const verdict = verdictOn(now, TITLE, hunts, gone);
  return 'keep' in verdict ? verdict.keep : `CLOSED: ${verdict.close}`;
};

describe('unit · flake-hunt · a test quiet for long enough', () => {
  test('sixteen orders of its suite since it last failed: closed, with the count and what reopens it', () => {
    expect(QUIET_ROUNDS).toBe(16);
    expect(kept(issue())).toBe(
      'CLOSED: This last failed on 2026-12-28. Since then 16 rounds of `unit` ran to their end, each in an order of its own, and it failed in none of them. If it fails in a hunt again, the hunt reopens this issue by itself: nobody has to watch it.',
    );
  });

  test('fifteen are not enough', () => {
    expect(kept(issue(), [hunt(7, 15)])).toBe('15 of 16 quiet rounds of unit');
  });

  test('rounds of the other suite, and rounds cut short, prove nothing', () => {
    expect(kept(issue(), month({ suite: 'live' }))).toBe('0 of 16 quiet rounds of unit');
    expect(kept(issue(), month({ ok: false, complete: false }))).toBe(
      '0 of 16 quiet rounds of unit',
    );
  });

  test('a red round that ran to its end counts: another test’s failure is not this one’s', () => {
    const other = [{ file: 'packages/b.test.ts', test: 'b', excerpt: '' }];
    expect(kept(issue(), month({ ok: false, failures: other }))).toStartWith('CLOSED');
  });

  test('one seed replayed sixteen times is one order', () => {
    const again = Array.from({ length: 16 }, () => round({ seed: 5 }));
    expect(quietRounds([{ at: day(7), rounds: again }], TITLE, 'unit', FAILED)).toBe(1);
  });

  test('the count starts at the newest filing, a comment of the hunt’s included', () => {
    const again = issue({}, [said({ createdAt: day(20) })]);
    expect(kept(again)).toBe('8 of 16 quiet rounds of unit');
  });

  test('a failure a hunt holds and nobody could file starts the count again', () => {
    const [first, ...rest] = month();
    const hunts = [first as Hunt, { at: day(8), rounds: [failing] }, ...rest];
    expect(kept(issue(), hunts)).toBe('12 of 16 quiet rounds of unit');
  });

  test('one that failed in both suites waits for both', () => {
    const both = issue({}, [said({ body: filing('live') })]);
    expect(kept(both)).toBe('0 of 16 quiet rounds of live');
    expect(kept(both, [...month(), ...month({ suite: 'live' })])).toStartWith('CLOSED');
  });

  test('a red run with no test named is judged by its own title', () => {
    const title = 'flake: unit run red with no failing test named';
    const unnamed = { at: day(29), rounds: [round({ ok: false, complete: false })] };
    expect(verdictOn(issue(), title, month())).toHaveProperty('close');
    expect(verdictOn(issue(), title, [...month(), unnamed])).toEqual({
      keep: 'it failed in the newest hunt',
    });
  });
});

describe('unit · flake-hunt · a test that is gone', () => {
  const gone = 'Its test was renamed.';

  test('closes at once, saying so', () => {
    expect(kept(issue(), [hunt(7, 1)], gone)).toStartWith('CLOSED: Its test was renamed. If it');
  });

  test('not while the newest hunt still saw it fail', () => {
    expect(kept(issue(), [{ at: day(7), rounds: [failing] }], gone)).toBe(
      'it failed in the newest hunt',
    );
  });
});

describe('unit · flake-hunt · an issue that is not the hunt’s alone', () => {
  const person = { login: 'someone', __typename: 'User' };
  const maintainer = { login: 'developerz-ai', __typename: 'Bot' };

  test.each([
    ['a person opened it', issue({ author: person }), 'someone wrote in it'],
    ['a person commented', issue({}, [said({ author: person })]), 'someone wrote in it'],
    [
      'the maintainer bot commented',
      issue({}, [said({ author: maintainer })]),
      'developerz-ai wrote in it',
    ],
    [
      'a person whose name is the bot’s',
      issue({}, [said({ author: { ...HUNT, __typename: 'User' } })]),
      'github-actions wrote in it',
    ],
    [
      'an account since deleted',
      issue({}, [said({ author: null })]),
      'a deleted account wrote in it',
    ],
    ['a person edited it', issue({ editor: person }), 'someone edited it'],
    ['a person edited a comment', issue({}, [said({ editor: person })]), 'someone edited it'],
    [
      'more was said than was read',
      issue({ comments: { totalCount: 101, nodes: [] } }),
      '101 comments, of which 0 were read',
    ],
    [
      'the label was taken off',
      issue({ labels: { nodes: [{ name: 'bug' }] } }),
      'it has no flake-hunt label any more',
    ],
    ['it was closed meanwhile', issue({ state: 'CLOSED' }), 'it is closed'],
    ['nothing in it names a suite', issue({ body: 'edited away' }), 'it names no suite'],
  ])('%s: left open, quiet or gone', (_why, now, why) => {
    expect(kept(now)).toBe(why);
    if (why !== 'it names no suite') expect(kept(now, month(), 'Gone.')).toBe(why);
  });
});
