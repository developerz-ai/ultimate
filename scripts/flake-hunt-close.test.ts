// `flake-hunt-close.ts` end to end over a `gh` and a `bun test` of the test's: which issue is closed
// and with what, a dry run that closes none, a test that left the tree, and every refused call told.

import { afterAll, describe, expect, test } from 'bun:test';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { closeQuiet } from './flake-hunt-close';
import type { HuntSuite, RoundDoc } from './flake-hunt-round';
import { HUNT_ROUNDS } from './flake-hunt-round';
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
const roundOf = (suite: HuntSuite, round: number, complete: boolean): RoundDoc => ({
  ...{ suite, round, complete, seed: round, ok: true },
  ...{ failures: [], findings: [], rerun: '', tail: '' },
});
/** One hunt whose first `count` rounds of `unit` were quiet, the others cut short: `gh` holds none here. */
const hunted = (count: number): readonly RoundDoc[] => [
  ...Array.from({ length: 16 }, (_, at) => roundOf('unit', at + 1, at < count)),
  ...HUNT_ROUNDS.map((round) => roundOf('live', round, false)),
];
const quiet = hunted(16);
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
      const head = `<testsuites name="bun test" tests="${cases.length}" failures="0">`;
      await Bun.write(report, `${head}${cases.join('')}</testsuites>\n`);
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

  test('a round of this very hunt that never arrived: no quiet test is closed over it', async () => {
    const { wrote, gh } = github([title]);
    const rounds = quiet.filter((one) => one.suite !== 'live' || one.round !== 2);
    const done = await judge(gh, { rounds });

    expect(done.kept[0]).toContain('of which not every round could be read');
    expect(wrote).toEqual([]);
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

describe('unit · flake-hunt · close · what is said while it judges', () => {
  test('a person who writes while the file is loaded keeps the issue', async () => {
    const title = `flake: ${FILE} > a > adds`;
    const quietly = github([title]);
    const person = github([title], 'nothing', { login: 'someone', __typename: 'User' });
    let reads = 0;
    const done = await judge((args) => {
      if (args[1] === 'graphql') reads += 1;
      return (reads > 1 ? person : quietly).gh(args);
    }, {});
    expect(done.kept).toEqual([`#1 someone wrote in it: ${title}`]);
    expect([...quietly.wrote, ...person.wrote]).toEqual([]);
  });
});

describe('unit · flake-hunt · close · a test that left the tree', () => {
  const one = hunted(1);
  const last = async (title: string): Promise<string> => {
    const { wrote, gh } = github([title]);
    const done = await judge(gh, { rounds: one });
    return wrote[0] ?? done.kept[0] ?? '';
  };

  test('its file deleted: closed without the wait, and the comment says so', async () => {
    expect(await last('flake: packages/gone.test.ts > a > adds')).toContain(
      'issue close 1 --comment The repository holds no `packages/gone.test.ts` any more',
    );
  });

  test.each([
    ['its file does not list it', `flake: ${FILE} > a > subtracts`, ['a > adds']],
    ['its file did not load', `flake: ${FILE} > a > subtracts`, undefined],
    ['a nested run printed the file', 'flake: apps/web/x.test.ts > a > adds', ['a > adds']],
    ['its path leaves the tree', 'flake: ../x.test.ts > a > adds', ['a > adds']],
    ['it names no file', 'flake: unit run red with no failing test named', ['a > adds']],
  ])('%s: that is no proof, so the bound decides', async (_why, title, names) => {
    const { wrote, gh } = github([title]);
    const done = await judge(gh, { rounds: one, names });

    expect(done.kept).toEqual([`#1 1 of 16 quiet rounds of unit: ${title}`]);
    expect(wrote).toEqual([]);
  });

  const MAY = `\`${FILE}\` lists no test of this name: it may have been renamed or deleted.`;
  test.each([
    ['its file does not list it', `flake: ${FILE} > a > subtracts`, ['a > adds'], true],
    ['its file lists it', `flake: ${FILE} > a > adds`, ['a > adds'], false],
    ['its file did not load', `flake: ${FILE} > a > subtracts`, undefined, false],
    ['a failure outside of any test', `flake: ${FILE} > (unnamed)`, ['a > adds'], false],
    // The test of `asks` is registered only where a service is up, and none is where the names are asked.
    ['its name is in the source all the same', `flake: ${FILE} > a > asks`, ['a > adds'], false],
    [
      'a value only the round knew was cut from the name',
      `flake: ${FILE} > a > sends [redacted] on`,
      ['a > sends it on'],
      false,
    ],
    [
      'a title cut at GitHub’s length',
      `${`flake: ${FILE} > ${'x'.repeat(400)}`.slice(0, 239)}…`,
      ['x'.repeat(400)],
      false,
    ],
  ])(
    'quiet, and %s: closed, and the comment supposes only what it may',
    async (_why, title, names, may) => {
      const { wrote, gh } = github([title]);
      await judge(gh, { names });

      expect(wrote).toHaveLength(1);
      expect(wrote[0]).toContain('16 rounds of `unit`');
      expect(wrote[0]?.includes(MAY)).toBe(may);
    },
  );
});

describe('unit · flake-hunt · close · a call GitHub refused', () => {
  const titles = ['flake: packages/gone.test.ts > a > b', `flake: ${FILE} > a > adds`];

  test.each([
    ['issue list', 'list the open flake-hunt issues', []],
    // Nothing is quiet while the hunts before this one are unknown: the deleted file's alone closes.
    ['run list', 'list the hunts of main', ['issue close 1']],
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
