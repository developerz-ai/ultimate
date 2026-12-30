// `flake-hunt-verdict.ts`: when a flake issue closes with nobody asked. Its test has to stay quiet for
// 16 distinct orders of its own suite that ran to their end; an issue anybody but the hunt wrote in is
// never closed, however quiet its test.

import { describe, expect, test } from 'bun:test';
import type { Hunt } from './flake-hunt-history';
import { huntOf, unreadHunt } from './flake-hunt-history';
import type { HuntSuite, RoundDoc } from './flake-hunt-round';
import { HUNT_ROUNDS, HUNT_SUITES } from './flake-hunt-round';
import type { IssueNow } from './flake-hunt-verdict';
import { QUIET_ROUNDS, verdictOn } from './flake-hunt-verdict';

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
/** `rounds` as one hunt left them: numbered, and every other round of it there but cut short. */
const whole = (at: string, rounds: readonly RoundDoc[]): Hunt => {
  const left = HUNT_SUITES.flatMap((suite) => {
    const own = rounds.filter((one) => one.suite === suite);
    const cut = HUNT_ROUNDS.slice(own.length).map(() => round({ suite, complete: false }));
    return [...own, ...cut].map((one, index) => ({ ...one, round: index + 1 }));
  });
  return huntOf(at, left);
};
/** `count` quiet rounds of `suite`, in one hunt `n` days after the failure. */
const hunt = (n: number, count: number, over: Partial<RoundDoc> = {}): Hunt =>
  whole(
    day(n),
    Array.from({ length: count }, () => round({ ...over, seed: ++seed })),
  );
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
const kept = (
  now: IssueNow,
  hunts: readonly Hunt[] = month(),
  test: Parameters<typeof verdictOn>[3] = {},
): string => {
  const verdict = verdictOn(now, TITLE, hunts, test);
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
    expect(kept(issue(), [whole(day(7), again)])).toBe('1 of 16 quiet rounds of unit');
  });

  test('the count starts at the newest filing, a comment of the hunt’s included', () => {
    const again = issue({}, [said({ createdAt: day(20) })]);
    expect(kept(again)).toBe('8 of 16 quiet rounds of unit');
  });

  test('a failure a hunt holds and nobody could file starts the count again, and dates the comment', () => {
    const unfiled = whole(day(8), [failing]);
    const [first, ...rest] = month();
    expect(kept(issue(), [first as Hunt, unfiled, ...rest])).toBe('12 of 16 quiet rounds of unit');

    const later = [7, 14, 21, 28].map((n) => hunt(n + 8, 4));
    expect(kept(issue(), [unfiled, ...later])).toStartWith(
      'CLOSED: This last failed on 2027-01-05.',
    );
  });

  // Its artifact may name the failure nobody could file: 16 quiet rounds before it prove nothing.
  test('a hunt nobody could read starts the count again too, and says so', () => {
    expect(kept(issue(), [...month(), unreadHunt(day(29))])).toBe(
      '0 of 16 quiet rounds of unit since the hunt of 2027-01-26, of which not every round could be read',
    );
    const after = [30, 37, 44, 51].map((n) => hunt(n, 4));
    expect(kept(issue(), [unreadHunt(day(29)), ...after])).toStartWith('CLOSED');
  });

  // One round of eight never arrived, and nothing says it was not the one the test failed in.
  test.each([...HUNT_SUITES])('a hunt that lacks a round of %s is not a quiet one', (suite) => {
    const all = HUNT_SUITES.flatMap((one) =>
      HUNT_ROUNDS.map((n) => round({ suite: one, round: n })),
    );
    const newest = (rounds: readonly RoundDoc[]) =>
      kept(issue(), [...month(), huntOf(day(35), rounds)]);
    expect(newest(all)).toStartWith('CLOSED');
    expect(newest(all.filter((one) => one.suite !== suite || one.round !== 3))).toBe(
      '0 of 16 quiet rounds of unit since the hunt of 2027-02-01, of which not every round could be read',
    );
  });

  test('a failure in the other suite that nobody filed is waited out in that suite too', () => {
    const live = whole(day(1), [round({ ...failing, suite: 'live' })]);
    expect(kept(issue(), [live, ...month()])).toBe('0 of 16 quiet rounds of live');
    expect(kept(issue(), [live, ...month(), ...month({ suite: 'live' })])).toStartWith('CLOSED');
  });

  test('one that failed in both suites waits for both', () => {
    const both = issue({}, [said({ body: filing('live') })]);
    expect(kept(both)).toBe('0 of 16 quiet rounds of live');
    expect(kept(both, [...month(), ...month({ suite: 'live' })])).toStartWith('CLOSED');
  });

  test('a red run with no test named is judged by its own title', () => {
    const title = 'flake: unit run red with no failing test named';
    const unnamed = whole(day(29), [round({ ok: false, complete: false })]);
    expect(verdictOn(issue(), title, month())).toHaveProperty('close');
    expect(verdictOn(issue(), title, [...month(), unnamed])).toEqual({
      keep: 'it failed in the newest hunt',
    });
  });
});

describe('unit · flake-hunt · a test that is gone', () => {
  const gone = 'The repository holds no `a.test.ts` any more.';

  test('its file left the tree: closed at once, saying so', () => {
    expect(kept(issue(), [hunt(7, 1)], { gone })).toStartWith(`CLOSED: ${gone} If it`);
  });

  test('not while the newest hunt still saw it fail', () => {
    expect(kept(issue(), [whole(day(7), [failing])], { gone })).toBe(
      'it failed in the newest hunt',
    );
  });

  test('a name its file does not list changes the comment, never the wait', () => {
    const unlisted = 'It may have been renamed.';
    expect(kept(issue(), [hunt(7, 15)], { unlisted })).toBe('15 of 16 quiet rounds of unit');
    expect(kept(issue(), month(), { unlisted })).toContain(`in none of them. ${unlisted} If it`);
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
    if (why !== 'it names no suite') expect(kept(now, month(), { gone: 'Gone.' })).toBe(why);
  });
});
