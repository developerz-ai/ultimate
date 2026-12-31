// `flake-hunt-verdict.ts`: when a flake issue closes with nobody asked. Its test has to stay quiet for
// 16 orders of each suite, in hunts whose every round is there and ran to its end; an issue anybody
// but the hunt wrote in is never closed, however quiet its test.

import { describe, expect, test } from 'bun:test';
import type { Hunt } from './flake-hunt-history';
import { huntOf } from './flake-hunt-history';
import type { RoundDoc } from './flake-hunt-round';
import { HUNT_ROUNDS, HUNT_SUITES } from './flake-hunt-round';
import type { IssueNow } from './flake-hunt-verdict';
import { QUIET_ROUNDS, verdictOn } from './flake-hunt-verdict';

const FILE = 'packages/core/src/a.test.ts';
const TITLE = `flake: ${FILE} > a > adds`;
const FAILED = '2026-12-28T10:00:00Z';
const day = (n: number): string => new Date(Date.parse(FAILED) + n * 86_400_000).toISOString();

let seed = 0;
const quiet = (): RoundDoc[] =>
  HUNT_SUITES.flatMap((suite) =>
    HUNT_ROUNDS.map((round) => ({
      ...{ suite, round, seed: ++seed, ok: true, complete: true },
      ...{ failures: [], findings: [], rerun: '', tail: '' },
    })),
  );
/** A hunt `n` days after the failure, whose fifth of eight rounds is `over`, or is not there. */
const hunt = (n: number, over: Partial<RoundDoc> | 'missing' = {}): Hunt =>
  huntOf(
    day(n),
    quiet().flatMap((one, at) => {
      if (at !== 4) return [one];
      return over === 'missing' ? [] : [{ ...one, ...over }];
    }),
  );
const month = [7, 14, 21, 28].map((n) => hunt(n));
const fails = { ok: false, failures: [{ file: FILE, test: 'a > adds', excerpt: '' }] };

const HUNT = { login: 'github-actions', __typename: 'Bot' };
const said = (over: object = {}) => ({ createdAt: FAILED, author: HUNT, editor: null, ...over });
const issue = (over: Partial<IssueNow> = {}, comments: readonly ReturnType<typeof said>[] = []) =>
  ({
    ...said(),
    state: 'OPEN',
    labels: { nodes: [{ name: 'flake-hunt' }] },
    comments: { totalCount: comments.length, nodes: comments },
    ...over,
  }) as IssueNow;
const kept = (now: IssueNow, hunts: readonly Hunt[] = month): string => {
  const verdict = verdictOn(now, TITLE, hunts);
  return 'keep' in verdict ? verdict.keep : `CLOSED: ${verdict.close}`;
};

describe('unit · flake-hunt · a test quiet for long enough', () => {
  test('sixteen orders of each suite since it was filed: closed, with the count and what reopens it', () => {
    expect(QUIET_ROUNDS).toBe(16);
    expect(kept(issue())).toBe(
      'CLOSED: Since 2026-12-28 each suite ran to its end 16 times, each time in an order of its own, and this failed in none of them. If it fails in a hunt again, the hunt reopens this issue by itself: nobody has to watch it.',
    );
  });

  test('twelve are not enough, nor sixteen before its newest filing, a comment included', () => {
    expect(kept(issue(), month.slice(1))).toBe('12 of 16 quiet rounds since 2026-12-28');
    const again = issue({}, [said({ createdAt: day(20) })]);
    expect(kept(again)).toBe('8 of 16 quiet rounds since 2027-01-17');
  });

  test('another test’s failure is not this one’s', () => {
    const other = { ok: false, failures: [{ file: 'packages/b.test.ts', test: 'b', excerpt: '' }] };
    expect(kept(issue(), [...month.slice(1), hunt(35, other)])).toStartWith('CLOSED');
  });

  test('a seed replayed by hand is one order, however often', () => {
    const again = [1, 2, 3, 4].map((n) =>
      huntOf(
        day(n),
        quiet().map((one) => ({ ...one, seed: 5 })),
      ),
    );
    expect(kept(issue(), again)).toBe('1 of 16 quiet rounds since 2026-12-28');
  });
});

describe('unit · flake-hunt · the count starts again after a hunt that proves nothing', () => {
  // The round that is not there, or did not get to the test, may be the one it failed in.
  test.each([
    ['it holds a failure nobody could file', fails],
    ['a round of it never arrived', 'missing' as const],
    ['a worker died in a round before the test ran', { complete: false, ok: false }],
  ])('%s', (_why, over) => {
    const bad = hunt(35, over);
    expect(kept(issue(), [...month, bad])).toBe('0 of 16 quiet rounds since 2027-02-01');
    expect(kept(issue(), [bad, ...month])).toBe('0 of 16 quiet rounds since 2027-02-01');
    const after = [42, 49, 56, 63].map((n) => hunt(n));
    expect(kept(issue(), [...month, bad, ...after])).toStartWith('CLOSED: Since 2027-02-01 ');
  });

  test('none of its rounds could be read', () => {
    expect(kept(issue(), [...month, huntOf(day(29), [])])).toBe(
      '0 of 16 quiet rounds since 2027-01-26',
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
  ])('%s: left open, however quiet', (_why, now, why) => {
    expect(kept(now)).toBe(why);
  });
});
