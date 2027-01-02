// `flake-hunt-replay.ts` over an injected `gh` and runner: whose issue is asked about at all, each
// recorded seed run on the file alone without the job's token, and a test that is gone, skipped or
// unheard of counted as no pass.

import { describe, expect, test } from 'bun:test';
import { orderTable, SAW_FAIL } from './flake-hunt-close';
import { type FileRunner, ORDERS_ASKED, type Replay, replayOpen } from './flake-hunt-replay';
import type { RoundDoc } from './flake-hunt-round';
import type { RunResult } from './lib/run';

const FILE = 'packages/core/src/a.test.ts';
const TITLE = `flake: ${FILE} > a > adds`;

const roundsOf = (
  over: (at: number) => Partial<RoundDoc> = () => ({}),
  count: number = ORDERS_ASKED,
): readonly RoundDoc[] =>
  Array.from({ length: count }, (_, at) => ({
    suite: 'unit',
    seed: at + 1,
    round: at + 1,
    ok: true,
    failures: [],
    passed: [{ file: FILE, tests: ['a > adds', 'b'] }],
    findings: [],
    rerun: 'R',
    tail: '',
    ...over(at),
  }));

const answer = (output: string, ok = true): RunResult => ({
  command: [],
  code: ok ? 0 : 1,
  ok,
  output,
  durationMs: 1,
  timedOut: false,
});

const body = (...seeds: readonly number[]): string =>
  `${SAW_FAIL}.\n\n${orderTable(seeds.map((seed) => ({ suite: 'unit', round: 1, seed })))}`;

const LABELS = [{ name: 'flake-hunt' }];
const ghOf =
  (issues: readonly { number: number; title: string; body: string }[]) =>
  async (args: readonly string[]): Promise<RunResult> => {
    if (args[1] === 'list') return answer(JSON.stringify(issues));
    const issue = issues.find(({ number }) => String(number) === args[2]);
    const shown = { state: 'OPEN', labels: LABELS, body: issue?.body, comments: [] };
    return answer(JSON.stringify(shown));
  };
const gh = ghOf([{ number: 7, title: TITLE, body: body(90, 91) }]);

/** The replays of a hunt in which `gh` refused nothing. */
const replaysOf = async (
  input: Omit<Parameters<typeof replayOpen>[0], 'root'>,
): Promise<readonly Replay[]> => {
  const { replays, findings } = await replayOpen({ root: '.', ...input });
  expect(findings).toEqual([]);
  return replays;
};

/** A runner whose report holds `cases` for the seed it was asked. */
const writing =
  (cases: (seed: string) => string, asked: string[] = []): FileRunner =>
  async (command) => {
    const seed = command.find((arg) => arg.startsWith('--seed='))?.slice('--seed='.length) ?? '';
    const out = command.find((arg) => arg.startsWith('--reporter-outfile='));
    asked.push(`${command[2] ?? ''} ${seed}`);
    await Bun.write(
      (out ?? '').slice('--reporter-outfile='.length),
      `<testsuites><testsuite>${cases(seed)}</testsuite></testsuites>`,
    );
    return answer('');
  };
const PASSES = `<testcase name="a &gt; adds" file="${FILE}"/>`;

describe('unit · flake-hunt · the seeds of an open issue', () => {
  test('each recorded seed is run on the file alone, once for two issues of one file', async () => {
    const asked: string[] = [];
    const two = ghOf([
      { number: 7, title: TITLE, body: body(90, 91) },
      { number: 8, title: `flake: ${FILE} > b`, body: body(91) },
    ]);
    const replays = await replaysOf({
      rounds: roundsOf(),
      gh: two,
      runner: writing(() => `${PASSES}<testcase name="b" file="${FILE}"/>`, asked),
    });
    expect(asked).toEqual([`./${FILE} 90`, `./${FILE} 91`]);
    expect(replays.map(({ number, red, unread }) => ({ number, red, unread }))).toEqual([
      { number: 7, red: [], unread: [] },
      { number: 8, red: [], unread: [] },
    ]);
    expect(replays[0]?.orders.map(({ seed }) => seed)).toEqual([1, 2, 3, 4]);
  });

  test('a seed still red keeps what it said; one in which the test never ended is unread', async () => {
    const failed = `<testcase name="a &gt; adds" file="${FILE}"><failure>Expected: 1</failure></testcase>`;
    const skipped = `<testcase name="a &gt; adds" file="${FILE}"><skipped/></testcase>`;
    const runner = writing((seed) => (seed === '90' ? failed : skipped));
    const [one] = await replaysOf({ rounds: roundsOf(), gh, runner });
    expect(one).toMatchObject({ red: [{ seed: 90, excerpt: 'Expected: 1' }], unread: [91] });
  });

  // Bun blames what a test throws after its end on whichever test runs by then, or on none at all.
  test('a run that exited red is no pass of any test in it, whomever its report blames', async () => {
    const other = `<testcase name="b" file="${FILE}"><failure>late</failure></testcase>`;
    const runner: FileRunner = async (command, cwd, env) => {
      await writing((seed) => (seed === '90' ? PASSES : `${PASSES}${other}`))(command, cwd, env);
      return answer('', false);
    };
    const [one] = await replaysOf({ rounds: roundsOf(), gh, runner });
    expect(one).toMatchObject({ red: [], unread: [90, 91] });
  });

  test('no test is handed the token that reads the issues', async () => {
    const before = Bun.env['GH_TOKEN'];
    Bun.env['GH_TOKEN'] = 'synthetic';
    try {
      const seen: unknown[] = [];
      const runner: FileRunner = async (command, cwd, env) => {
        seen.push(env['GH_TOKEN'], env['GITHUB_TOKEN']);
        return writing(() => PASSES)(command, cwd, env);
      };
      await replayOpen({ root: '.', rounds: roundsOf(), gh, runner });
      expect(seen).toEqual([undefined, undefined, undefined, undefined]);
    } finally {
      if (before === undefined) delete Bun.env['GH_TOKEN'];
      else Bun.env['GH_TOKEN'] = before;
    }
  });

  test('past the time it has, a seed is unread and nothing more is started', async () => {
    let at = 0;
    const asked: string[] = [];
    const runner: FileRunner = async (command, cwd, env) => {
      at += 21 * 60_000;
      return writing(() => PASSES, asked)(command, cwd, env);
    };
    const [one] = await replaysOf({ rounds: roundsOf(), gh, runner, now: () => at });
    expect(asked).toHaveLength(1);
    expect(one).toMatchObject({ red: [], unread: [91] });
  });
});

describe('unit · flake-hunt · whose issue is asked about', () => {
  const never: FileRunner = async () => expect.unreachable('nothing to replay');
  const none = async (rounds: readonly RoundDoc[], asking = gh) =>
    expect(await replaysOf({ rounds, gh: asking, runner: never })).toEqual([]);

  test('a test that was renamed or deleted passed nowhere', async () => {
    await none(roundsOf(() => ({ passed: [{ file: FILE, tests: ['a > adds two'] }] })));
  });

  test('one round in which it did not pass is enough to leave the issue alone', async () => {
    await none(roundsOf((at) => (at === 2 ? { passed: [] } : {})));
    const failures = [{ file: FILE, test: 'a > adds', excerpt: '' }];
    await none(roundsOf((at) => (at === 2 ? { failures } : {})));
  });

  test('a lost round, or one seed in all of them, is fewer orders than a hunt has', async () => {
    await none(roundsOf(undefined, ORDERS_ASKED - 1));
    await none(roundsOf(() => ({ seed: 5 })));
  });

  test('an issue that records no seed is a person’s to close', async () => {
    await none(roundsOf(), ghOf([{ number: 7, title: TITLE, body: 'seen on my machine' }]));
  });

  test('a title cut short that two tests share is nobody’s', async () => {
    const long = 'x'.repeat(300);
    const title = `${`flake: ${FILE} > ${long}`.slice(0, 239)}…`;
    const passed = [{ file: FILE, tests: [`${long} one`, `${long} two`] }];
    await none(
      roundsOf(() => ({ passed })),
      ghOf([{ number: 7, title, body: body(90) }]),
    );
  });

  // The test it was filed for may be the one that was renamed, past the place the title is cut.
  test('a title cut short is a person’s to close, though one test alone begins like it', async () => {
    const long = `${'x'.repeat(300)} renamed`;
    const title = `${`flake: ${FILE} > ${long}`.slice(0, 239)}…`;
    await none(
      roundsOf(() => ({ passed: [{ file: FILE, tests: [long] }] })),
      ghOf([{ number: 7, title, body: body(90) }]),
    );
  });

  // Cut at its length, the name of another test reads to the letter like this one's whole name.
  test('a title that may have been cut is a person’s to close, though a test has that very name', async () => {
    const name = `${'x'.repeat(239 - `flake: ${FILE} > `.length)}…`;
    await none(
      roundsOf(() => ({ passed: [{ file: FILE, tests: [name] }] })),
      ghOf([{ number: 7, title: `flake: ${FILE} > ${name}`, body: body(90) }]),
    );
  });

  test('a list gh refuses is an error with its code, never an empty answer', async () => {
    const refusing = async (): Promise<RunResult> => answer('HTTP 502', false);
    const refusal = await replayOpen({ root: '.', rounds: roundsOf(), gh: refusing }).catch(
      (cause: unknown) => cause,
    );
    expect(refusal).toMatchObject({ code: 'X_FLAKE_HUNT_FILE_FAILED' });
  });
});

// The list is the first thing read, and the replays of the issues before one take up to 20 minutes.
describe('unit · flake-hunt · an issue that changed since it was listed', () => {
  const two = [
    { number: 7, title: TITLE, body: body(90) },
    { number: 8, title: `flake: ${FILE} > b`, body: body(91) },
  ];
  const BOTH = `${PASSES}<testcase name="b" file="${FILE}"/>`;
  /** A hunt over both issues, `said` being what `gh` shows of the first once it is asked for it. */
  const hunted = async (said: RunResult) => {
    const asked: string[] = [];
    const answered = await replayOpen({
      root: '.',
      rounds: roundsOf(),
      gh: async (args) => (args[1] === 'view' && args[2] === '7' ? said : await ghOf(two)(args)),
      runner: writing(() => BOTH, asked),
    });
    return { asked, ...answered };
  };
  const shown = (over: object): RunResult =>
    answer(
      JSON.stringify({ state: 'OPEN', labels: LABELS, body: body(90), comments: [], ...over }),
    );

  test.each([
    ['its label taken off', shown({ labels: [{ name: 'bug' }] })],
    ['closed', shown({ state: 'CLOSED' })],
    [
      'deleted',
      answer('GraphQL: Could not resolve to an issue or pull request with the number of 7.', false),
    ],
  ])('%s: it is asked nothing more, and the others are replayed', async (_, said) => {
    const { asked, replays, findings } = await hunted(said);
    expect(replays.map(({ number }) => number)).toEqual([8]);
    expect(asked).toEqual([`./${FILE} 91`]);
    expect(findings).toEqual([]);
  });

  test('one gh refuses to show is a finding, and the others are replayed all the same', async () => {
    const { replays, findings } = await hunted(answer('HTTP 502', false));
    expect(replays.map(({ number }) => number)).toEqual([8]);
    expect(findings.map(({ code, cause }) => [code, cause])).toEqual([
      ['X_FLAKE_HUNT_FILE_FAILED', 'gh could not read issue #7: HTTP 502'],
    ]);
  });
});
