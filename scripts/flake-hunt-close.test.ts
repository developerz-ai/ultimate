// `flake-hunt-close.ts` end to end over a `gh` and a `bun test` of the test's: which issue is closed
// and with what, a dry run that closes none, a test that left the tree, and every refused call told.

import { afterAll, describe, expect, test } from 'bun:test';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { closeQuiet } from './flake-hunt-close';
import type { RoundDoc } from './flake-hunt-round';
import type { RunResult } from './lib/run';

const trees = tempTrees();
afterAll(() => trees.dispose());

const answer = (output = '', ok = true): RunResult => ({
  command: [],
  code: ok ? 0 : 1,
  ok,
  output,
  durationMs: 1,
  timedOut: false,
});

const FILE = 'packages/a.test.ts';
/** Sixteen quiet orders of `unit`: this hunt's own rounds, for `gh` holds no older ones here. */
const quiet: readonly RoundDoc[] = Array.from({ length: 16 }, (_, at) => ({
  suite: 'unit',
  seed: at + 1,
  round: 1,
  ok: true,
  complete: true,
  failures: [],
  findings: [],
  rerun: '',
  tail: '',
}));
const BOT = { login: 'github-actions', __typename: 'Bot' };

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
        state: 'OPEN',
        createdAt: '2026-11-01T00:00:00Z',
        body: '| unit | 1 | 9 |',
        author,
        editor: null,
        labels: { nodes: [{ name: 'flake-hunt' }] },
        comments: { totalCount: 0, nodes: [] },
      };
      return answer(JSON.stringify({ data: { repository: { issue } } }));
    }
    // `commits`: every file but the one a nested run printed was once in the tree.
    if (args[0] === 'api') return answer(call.includes('path=apps/') ? '0' : '1');
    wrote.push(call);
    return answer();
  };
  return { wrote, gh };
};

/** A tree holding `FILE`, whose tests `bun` lists as `names`; undefined is a file that did not load. */
const judge = async (
  gh: ReturnType<typeof github>['gh'],
  over: { names?: readonly string[] | undefined; rounds?: readonly RoundDoc[]; dryRun?: boolean },
) => {
  const root = await trees.make('flake-hunt-close-');
  await Bun.write(`${root}/${FILE}`, "test('adds', () => {}); if (url) test('asks', () => {});");
  const { names = ['a > adds'], rounds = quiet, dryRun = false } = over;
  const bun = async (args: readonly string[]): Promise<RunResult> => {
    const report = args.find((one) => one.startsWith('--reporter-outfile='))?.split('=')[1] ?? '';
    const cases = names.map((name) => `<testcase name="${name.replaceAll('>', '&gt;')}" />`);
    if (!('names' in over) || over.names !== undefined) {
      await Bun.write(report, `<testsuites name="bun test" failures="0">${cases.join('')}`);
    }
    return answer('', false);
  };
  // The suite's clock is frozen before these dates.
  const now = Date.parse('2026-12-30T00:00:00Z');
  return closeQuiet({ root, rounds, dryRun, gh, bun, now });
};

describe('unit · flake-hunt · close', () => {
  const title = `flake: ${FILE} > a > adds`;

  test('a quiet issue is closed by its number, with the comment that says why', async () => {
    const { wrote, gh } = github([title]);
    const done = await judge(gh, {});

    expect(done).toEqual({ closed: [`closed #1: ${title}`], kept: [], findings: [] });
    expect(wrote).toHaveLength(1);
    expect(wrote[0]).toStartWith('issue close 1 --comment This last failed on 2026-11-01.');
    expect(wrote[0]).toContain('16 rounds of `unit`');
  });

  test('a dry run says so and writes nothing', async () => {
    const { wrote, gh } = github([title]);
    const done = await judge(gh, { dryRun: true });

    expect(done.closed[0]).toStartWith(`would close #1: ${title}`);
    expect(wrote).toEqual([]);
  });

  test('an issue a person opened stays, and the reason is told', async () => {
    const { wrote, gh } = github([title], 'nothing', { login: 'someone', __typename: 'User' });
    const done = await judge(gh, {});

    expect(done.kept).toEqual([`#1 someone wrote in it: ${title}`]);
    expect(wrote).toEqual([]);
  });

  test('no open issue asks nothing more', async () => {
    const { gh } = github([], 'run list');
    expect(await judge(gh, {})).toEqual({ closed: [], kept: [], findings: [] });
  });
});

describe('unit · flake-hunt · close · a test that left the tree', () => {
  const one = quiet.slice(0, 1);
  const last = async (title: string): Promise<string> => {
    const { wrote, gh } = github([title]);
    const done = await judge(gh, { rounds: one });
    return wrote[0] ?? done.kept[0] ?? '';
  };

  test('renamed, or its file deleted: closed without the wait, and the comment says which', async () => {
    expect(await last(`flake: ${FILE} > a > subtracts`)).toContain(
      `issue close 1 --comment \`${FILE}\` holds no test of this name any more: it was renamed or deleted.`,
    );
    expect(await last('flake: packages/gone.test.ts > a > adds')).toContain(
      'The repository holds no `packages/gone.test.ts` any more',
    );
  });

  test.each([
    ['its file did not load', `flake: ${FILE} > a > subtracts`, undefined],
    ['the file registers it only beside a service', `flake: ${FILE} > a > asks`, ['a > adds']],
    [
      'a value only the round knew was cut from the name',
      `flake: ${FILE} > a > sends [redacted] on`,
      ['a > sends it on'],
    ],
    ['a failure outside of any test has no name', `flake: ${FILE} > (unnamed)`, ['a > adds']],
    ['a nested run printed the file', 'flake: apps/web/x.test.ts > a > adds', ['a > adds']],
    ['its path leaves the tree', 'flake: ../x.test.ts > a > adds', ['a > adds']],
    ['it names no file', 'flake: unit run red with no failing test named', ['a > adds']],
  ])('%s: that is no proof, so the bound decides', async (_why, title, names) => {
    const { wrote, gh } = github([title]);
    const done = await judge(gh, { rounds: one, names });

    expect(done.kept).toEqual([`#1 1 of 16 quiet rounds of unit: ${title}`]);
    expect(wrote).toEqual([]);
  });

  test('a title cut at GitHub’s length is found again by the cut name', async () => {
    const long = 'x'.repeat(400);
    const cut = `flake: ${FILE} > ${long}`.slice(0, 239);
    const { wrote, gh } = github([`${cut}…`]);
    await judge(gh, { rounds: one, names: [long] });
    expect(wrote).toEqual([]);
  });
});

describe('unit · flake-hunt · close · a call GitHub refused', () => {
  const titles = ['flake: packages/gone.test.ts > a > b', `flake: ${FILE} > a > adds`];

  test.each([
    ['issue list', 'list the open flake-hunt issues', []],
    ['run list', 'list the hunts of main', ['issue close 1', 'issue close 2']],
    [
      '/commits',
      'ask for the commits of packages/gone.test.ts',
      ['issue close 1', 'issue close 2'],
    ],
    ['number=1', 'read #1', ['issue close 2']],
    ['issue close 1', 'close #1', ['issue close 2']],
  ])('`%s` is a finding, and the other issues are still judged', async (call, what, closed) => {
    const { wrote, gh } = github(titles, call);
    const done = await judge(gh, {});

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
