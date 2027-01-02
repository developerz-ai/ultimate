// `flake-hunt.ts`'s command line over injected spawns: a round's flags reach the run, a red round
// reports one finding per failing test with its rerun as the fix, bad flags are refused before
// anything spawns, and `file` reads the documents of `run` and `replay` back and refuses one it
// cannot read.

import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive; the round documents live in a temp tree.
import { join } from 'node:path';
import { flakeHunt } from './flake-hunt';
import type { RunResult } from './lib/run';
import { ScriptError } from './lib/script-error';

const result = (output: string, code: number): RunResult => ({
  command: [],
  code,
  ok: code === 0,
  output,
  durationMs: 1,
  timedOut: false,
});

const RED = JSON.stringify({
  ok: false,
  steps: [{ ok: false, output: 'packages/a.test.ts:\n(fail) a > b [1ms]' }],
  data: { reproduce: 'x test unit --workers 2 -- --randomize --seed=42' },
});

describe('unit · flake-hunt · run', () => {
  test('a red round answers one X_FLAKE_HUNT_TEST_FAILED per test, its rerun the fix', async () => {
    const asked: string[] = [];
    const runner = async (command: readonly string[]): Promise<RunResult> => {
      asked.push(command.join(' '));
      return result(RED, 1);
    };
    const answer = await flakeHunt(
      ['run', '--suite', 'unit', '--seed', '42', '--round', '3'],
      '.',
      {
        runner,
      },
    );
    expect(asked[0]).toEndWith('test unit --json -- --randomize --seed=42');
    expect(answer.ok).toBe(false);
    expect(answer.findings).toEqual([
      {
        code: 'X_FLAKE_HUNT_TEST_FAILED',
        cause: 'packages/a.test.ts > a > b failed under --randomize --seed=42',
        fix: 'bun run x -- test unit --workers 2 -- --randomize --seed=42',
        at: 'packages/a.test.ts',
      },
    ]);
    expect(answer.data).toMatchObject({ round: 3, seed: 42 });
  });

  test.each([
    [['run', '--suite', 'e2e']],
    [['run', '--suite', 'unit', '--seed', '0']],
    [['run', '--suite', 'unit', '--seed', 'abc']],
    [['hunt']],
    [['file']],
    [['replay']],
  ])('refuses %j before anything spawns', async (argv) => {
    let spawned = false;
    const runner = async (): Promise<RunResult> => {
      spawned = true;
      return result('{}', 0);
    };
    const refusal = await flakeHunt(argv, '.', { runner }).catch((cause: unknown) => cause);
    expect(refusal).toBeInstanceOf(ScriptError);
    expect((refusal as ScriptError).code).toBe('X_CLI_BAD_FLAG');
    expect(spawned).toBe(false);
  });
});

describe('unit · flake-hunt · file', () => {
  test('reads each round back, files its tests, and names a document it cannot read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-flake-hunt-'));
    try {
      const red = await flakeHunt(['run', '--suite', 'unit', '--seed', '42'], '.', {
        runner: async () => result(RED, 1),
      });
      const good = join(dir, 'unit-1.json');
      const junk = join(dir, 'live-1.json');
      await Bun.write(good, JSON.stringify(red));
      await Bun.write(junk, 'not a document');
      const created: string[] = [];
      const gh = async (args: readonly string[]): Promise<RunResult> => {
        if (args[0] === 'issue' && args[1] === 'create') created.push(args[5] ?? '');
        return result(args[1] === 'list' ? '[]' : '', 0);
      };
      const answer = await flakeHunt(['file', good, junk], '.', { gh });
      expect(created).toEqual(['flake: packages/a.test.ts > a > b']);
      expect(answer.ok).toBe(false);
      expect(answer.findings?.map((one) => one.code)).toEqual(['X_FLAKE_HUNT_UNREADABLE']);
      // The path is argv: carried verbatim when it is one inert shell word, a placeholder else.
      expect(answer.findings?.[0]?.fix).toEndWith(`> ${junk}`);
      const oddPath = join(dir, '$(boom).json');
      await Bun.write(oddPath, 'not a document');
      const odd = await flakeHunt(['file', oddPath], '.', { gh });
      expect(odd.findings?.[0]?.fix).toEndWith('> <round.json>');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // `isRound` read the fields of `null`, and the throw came before the first issue was filed.
  test('one malformed artifact is a finding, and the failures of the others are filed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-flake-hunt-'));
    try {
      const runner = async (): Promise<RunResult> => result(RED, 1);
      const red = await flakeHunt(['run', '--suite', 'unit', '--seed', '42'], '.', { runner });
      const paths = ['null.json', 'replay.json', 'unit-1.json'].map((name) => join(dir, name));
      await Bun.write(paths[0] ?? '', '{"data":null}');
      await Bun.write(paths[1] ?? '', '{"data":{"replays":[null]}}');
      await Bun.write(paths[2] ?? '', JSON.stringify(red));
      const created: string[] = [];
      const gh = async (args: readonly string[]): Promise<RunResult> => {
        if (args[1] === 'create' && args[0] === 'issue') created.push(args[5] ?? '');
        return result(args[1] === 'list' ? '[]' : '', 0);
      };
      const answer = await flakeHunt(['file', ...paths], '.', { gh });
      expect(created).toEqual(['flake: packages/a.test.ts > a > b']);
      expect(answer.ok).toBe(false);
      expect(answer.findings?.map(({ code, cause }) => [code, cause.split(' ')[0]])).toEqual([
        ['X_FLAKE_HUNT_UNREADABLE', paths[0]],
        ['X_FLAKE_HUNT_UNREADABLE', paths[1]],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // The whole way of a green hunt: four rounds that pass, the issue's seed run alone, the comment.
  const PASSES =
    '<testsuites><testsuite name="a"><testcase name="a &gt; b" file="packages/a.test.ts"/></testsuite></testsuites>';
  const runner = async (command: readonly string[]): Promise<RunResult> => {
    await Bun.write(join(command[3] ?? '', '1.xml'), PASSES);
    return result('{"ok":true,"data":{}}', 0);
  };
  const replayer = async (command: readonly string[]): Promise<RunResult> => {
    const out = command.find((arg) => arg.startsWith('--reporter-outfile=')) ?? '';
    await Bun.write(out.slice('--reporter-outfile='.length), PASSES);
    return result('', 0);
  };

  /** An open issue that keeps what it is told, as GitHub does. */
  const openIssue = () => {
    const title = 'flake: packages/a.test.ts > a > b';
    const body = '`flake-hunt` saw this fail.\n\n| unit | 1 | 42 |';
    const labels = [{ name: 'flake-hunt' }];
    const comments: { author: { login: string }; body: string }[] = [];
    const told: string[] = [];
    const gh = async (args: readonly string[]): Promise<RunResult> => {
      if (args[1] === 'list')
        return result(JSON.stringify([{ number: 7, title, state: 'OPEN' }]), 0);
      if (args[1] === 'view')
        return result(JSON.stringify({ title, state: 'OPEN', labels, body, comments }), 0);
      told.push(args.slice(0, 3).join(' '));
      comments.push({ author: { login: 'github-actions' }, body: args[4] ?? '' });
      return result('', 0);
    };
    return { gh, told, comments };
  };

  /**
   * Hunt `number`: four rounds that pass, the issue's seed run alone, and what is said of it. `first` is
   * the seed of its first round, and `between` runs after the issue was read and before it is answered.
   */
  async function hunt(
    number: number,
    { gh }: ReturnType<typeof openIssue>,
    { first = number * 10, between = () => {} }: { first?: number; between?: () => void } = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-flake-hunt-'));
    const before = Bun.env['GITHUB_RUN_NUMBER'];
    Bun.env['GITHUB_RUN_NUMBER'] = String(number);
    try {
      const paths: string[] = [];
      for (const round of [1, 2, 3, 4]) {
        const asked = ['--round', String(round), '--seed', String(first + round)];
        const argv = ['run', '--suite', 'unit', ...asked];
        paths.push(join(dir, `unit-${round}.json`));
        await Bun.write(paths.at(-1) ?? '', JSON.stringify(await flakeHunt(argv, '.', { runner })));
      }
      const replay = await flakeHunt(['replay', ...paths], '.', { gh, replayer });
      const replayed = join(dir, 'replay.json');
      await Bun.write(replayed, JSON.stringify(replay));
      between();
      return { replay, filed: await flakeHunt(['file', ...paths, replayed], '.', { gh }) };
    } finally {
      if (before === undefined) delete Bun.env['GITHUB_RUN_NUMBER'];
      else Bun.env['GITHUB_RUN_NUMBER'] = before;
      await rm(dir, { recursive: true, force: true });
    }
  }

  test('an open issue whose test passed everywhere is replayed, and told', async () => {
    const issue = openIssue();
    const { replay, filed } = await hunt(57, issue);
    expect(replay.lines).toEqual(['  #7: green under 1 of 1 recorded seed(s)']);
    expect(filed.ok).toBe(true);
    expect(issue.told).toEqual(['issue comment 7']);
    expect(issue.comments[0]?.body).toContain('`flake-hunt` saw this pass');
  });

  test('an issue gh does not show is a red replay, which says so and has its document', async () => {
    const issue = openIssue();
    const gh = (args: readonly string[]): Promise<RunResult> =>
      args[1] === 'view' ? Promise.resolve(result('HTTP 502', 1)) : issue.gh(args);
    const { replay } = await hunt(57, { ...issue, gh });
    expect(replay).toMatchObject({ ok: false, data: { replays: [] } });
    expect(replay.findings?.map(({ cause }) => cause)).toEqual([
      'gh could not read issue #7: HTTP 502',
    ]);
    expect(issue.told).toEqual([]);
  });

  test('the next hunt closes it, and one after a hunt that said nothing does not', async () => {
    const issue = openIssue();
    await hunt(57, issue);
    await hunt(59, issue);
    expect(issue.told).toEqual(['issue comment 7', 'issue comment 7']);
    await hunt(60, issue);
    expect(issue.told.at(-1)).toBe('issue close 7');
  });

  test('the same hunt run again, under four fresh seeds, is still one hunt', async () => {
    const issue = openIssue();
    await hunt(57, issue);
    await hunt(57, issue, { first: 900 });
    expect(issue.told).toEqual(['issue comment 7', 'issue comment 7']);
    await hunt(58, issue);
    expect(issue.told.at(-1)).toBe('issue close 7');
  });

  test('an issue somebody wrote on after it was read is left as it is', async () => {
    const issue = openIssue();
    await hunt(57, issue);
    const between = (): void => {
      const body = '`flake-hunt` saw this fail\n\n| unit | 1 | 77 |';
      issue.comments.push({ author: { login: 'somebody' }, body });
    };
    const { filed } = await hunt(58, issue, { between });
    expect(issue.told).toEqual(['issue comment 7']);
    expect(filed.ok).toBe(true);
    expect(filed.lines).toEqual([
      '  left #7 as it is, for it changed since this hunt read it: flake: packages/a.test.ts > a > b',
    ]);
  });
});
