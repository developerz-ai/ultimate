// `flake-hunt-close.ts` end to end over a `gh` of the test's: which issue is closed and with what, a dry
// run that closes none, nothing asked of the checkout, and every refused call told.

import { describe, expect, test } from 'bun:test';
import { closeQuiet } from './flake-hunt-close';
import type { RoundDoc } from './flake-hunt-round';
import { HUNT_SUITES } from './flake-hunt-round';
import type { RunResult } from './lib/run';

const answer = (output = '', ok = true): RunResult => ({
  command: [],
  code: ok ? 0 : 1,
  ok,
  output,
  durationMs: 1,
  timedOut: false,
});

/** Sixteen quiet orders of each suite: this hunt's own rounds, for `gh` holds no older ones here. */
const quiet: readonly RoundDoc[] = HUNT_SUITES.flatMap((suite) =>
  Array.from({ length: 16 }, (_, at) => ({
    ...{ suite, seed: at + 1, round: at + 1, ok: true, complete: true },
    ...{ failures: [], findings: [], rerun: '', tail: '' },
  })),
);
const BOT = { login: 'github-actions', __typename: 'Bot' };
const TITLE = 'flake: packages/a.test.ts > a > adds';

/** GitHub with the issues `titles`, numbered from 1; `refuse` is a piece of the call it turns down. */
const github = (titles: readonly string[], refuse = 'nothing', author: object = BOT) => {
  const wrote: string[] = [];
  const gh = async (args: readonly string[]): Promise<RunResult> => {
    const call = args.join(' ');
    if (call.includes(refuse)) return answer('HTTP 502', false);
    if (args[1] === 'list') {
      const issues = titles.map((title, at) => ({ number: at + 1, title }));
      return answer(JSON.stringify(args[0] === 'issue' ? issues : []));
    }
    if (args[1] === 'graphql') {
      const issue = {
        ...{ state: 'OPEN', createdAt: '2026-11-01T00:00:00Z', author, editor: null },
        labels: { nodes: [{ name: 'flake-hunt' }] },
        comments: { totalCount: 0, nodes: [] },
      };
      return answer(JSON.stringify({ data: { repository: { issue } } }));
    }
    wrote.push(call);
    return answer();
  };
  return { wrote, gh };
};

const judge = (
  gh: ReturnType<typeof github>['gh'],
  over: { rounds?: readonly RoundDoc[]; dryRun?: boolean } = {},
) => {
  const { rounds = quiet, dryRun = false } = over;
  // No tree at all: which commit is checked out says nothing about the test.
  const now = Date.parse('2026-12-30T00:00:00Z');
  return closeQuiet({ root: '/nowhere', rounds, dryRun, gh, now });
};

describe('unit · flake-hunt · close', () => {
  test('a quiet issue is closed by its number, with the comment that says why', async () => {
    const { wrote, gh } = github([TITLE]);
    const done = await judge(gh);

    expect(done).toEqual({ closed: [`closed #1: ${TITLE}`], kept: [], findings: [] });
    expect(wrote).toHaveLength(1);
    expect(wrote[0]).toStartWith('issue close 1 --comment Since 2026-11-01 each suite ran');
  });

  test('a round of this very hunt that never arrived: nothing is closed over it', async () => {
    const { wrote, gh } = github([TITLE]);
    const rounds = quiet.filter((one) => one.suite !== 'live' || one.round !== 2);
    const done = await judge(gh, { rounds });

    expect(done.kept).toEqual([`#1 0 of 16 quiet rounds since 2026-12-30: ${TITLE}`]);
    expect(wrote).toEqual([]);
  });

  // Its file may be in the tree of `main` all the same: the checkout is older, or by hand.
  test('a test that is not in the checkout waits like any other', async () => {
    const { wrote, gh } = github([TITLE]);
    const done = await judge(gh, { rounds: quiet.filter((one) => one.round <= 4) });

    expect(done.kept).toEqual([`#1 4 of 16 quiet rounds since 2026-11-01: ${TITLE}`]);
    expect(wrote).toEqual([]);
  });

  test('a dry run says so and writes nothing', async () => {
    const { wrote, gh } = github([TITLE]);
    const done = await judge(gh, { dryRun: true });

    expect(done.closed[0]).toStartWith(`would close #1: ${TITLE}`);
    expect(wrote).toEqual([]);
  });

  test('an issue a person opened stays, and the reason is told', async () => {
    const { wrote, gh } = github([TITLE], 'nothing', { login: 'someone', __typename: 'User' });
    const done = await judge(gh);

    expect(done.kept).toEqual([`#1 someone wrote in it: ${TITLE}`]);
    expect(wrote).toEqual([]);
  });

  test('no open issue asks nothing more', async () => {
    const { gh } = github([], 'run list');
    expect(await judge(gh)).toEqual({ closed: [], kept: [], findings: [] });
  });
});

describe('unit · flake-hunt · close · a call GitHub refused', () => {
  const titles = ['flake: packages/b.test.ts > a > b', TITLE];

  test.each([
    ['issue list', 'list the open flake-hunt issues', []],
    // Nothing is quiet while the hunts before this one are unknown.
    ['run list', 'list the hunts of main', []],
    ['number=1', 'read #1', ['issue close 2']],
    ['issue close 1', 'close #1', ['issue close 2']],
  ])('`%s` is a finding, and the other issues are still judged', async (call, what, closed) => {
    const { wrote, gh } = github(titles, call);
    const done = await judge(gh);

    expect(done.findings.map((one) => [one.code, one.cause, one.fix, one.at])).toEqual([
      [
        'X_FLAKE_HUNT_FILE_FAILED',
        `gh could not ${what}: HTTP 502`,
        'gh auth status && bun run scripts/flake-hunt.ts close --dry-run --json',
        'scripts/flake-hunt-close.ts',
      ],
    ]);
    expect(wrote.map((one) => one.split(' ').slice(0, 3).join(' '))).toEqual([...closed]);
  });
});
