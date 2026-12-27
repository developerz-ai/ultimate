// `bun run preflight`: which steps a diff earns, which findings are its own, and the one verdict —
// proved over a throwaway git repository with a recording runner, so no step really runs.

import { afterAll, describe, expect, test } from 'bun:test';
import { UNIT_TIMEOUT_MS } from './lib/coverage-schedule';
import { LONG_RUN_TIMEOUT_MS } from './lib/run';
import { preflight } from './preflight';
import { dropRepos, git, repo, result } from './preflight-fixture';
import {
  isOurs,
  movedSource,
  PREFLIGHT_RATCHETS,
  PREFLIGHT_RERUN_CAP,
  PREFLIGHT_RERUN_EACH,
  preflightSteps,
  rerunCandidates,
  rerunTargets,
  SERVE_GRAPH_TEST,
  touchedUnits,
} from './preflight-plan';
import type { StepRunner } from './preflight-step';
import { runCheap, runStep, scriptDocument } from './preflight-step';

afterAll(dropRepos);

const UNITS = ['cli', 'core', 'create-ultimate', 'scripts'];

describe('the plan', () => {
  test('touchedUnits: a package directory or scripts, never a tracked app or the docs', () => {
    expect(
      touchedUnits(
        [
          'packages/cli/src/a.ts',
          'packages/cli/README.md',
          'packages/create-ultimate/src/b.test.ts',
          'scripts/lib/x.ts',
          'examples/dummy/packages/core/src/c.ts',
          'wiki/Home.md',
        ],
        UNITS,
      ),
    ).toEqual(['cli', 'create-ultimate', 'scripts']);
  });

  test('movedSource: a source file added or gone, never one edited in place or a test', () => {
    const changed = [
      'packages/cli/src/new.ts',
      'packages/cli/src/gone.ts',
      'packages/cli/src/edited.ts',
      'packages/cli/src/gone.test.ts',
    ];
    const exists = (path: string) => !path.includes('gone');
    expect(movedSource(changed, ['packages/cli/src/new.ts'], exists)).toEqual([
      'packages/cli/src/new.ts',
      'packages/cli/src/gone.ts',
    ]);
  });

  test('preflightSteps: every cheap ratchet, coverage per unit, serve-graph only on a move', () => {
    const still = preflightSteps({ touched: ['cli'], moved: [] });
    expect(still.map((step) => step.name)).toEqual([...PREFLIGHT_RATCHETS, 'coverage cli']);
    expect(still.find((step) => step.name === 'coverage cli')?.command).toEqual([
      'bun',
      'run',
      'scripts/coverage-gate.ts',
      '--package',
      'cli',
      '--json',
    ]);
    const moved = preflightSteps({ touched: [], moved: ['packages/cli/src/new.ts'] });
    expect(moved.at(-1)?.command).toEqual(['bun', 'test', SERVE_GRAPH_TEST]);
  });

  // Coverage was killed at 600 s with 1,800 s of its own deadline left, so `coverage cli` answered
  // nothing: no suite, no file, no test name.
  test('a step outlasts every deadline inside it, so what is killed is named from inside', () => {
    const steps = preflightSteps({ touched: ['cli'], moved: [] });
    const limit = (name: string) => steps.find((step) => step.name === name)?.timeoutMs ?? 0;
    expect(limit('coverage cli')).toBeGreaterThan(UNIT_TIMEOUT_MS);
    expect(limit('test-typecheck-gate')).toBeGreaterThan(LONG_RUN_TIMEOUT_MS);
  });

  test('a cut unit is a step per part, so each part is one deadline and one verdict', () => {
    const steps = preflightSteps({
      touched: ['cli', 'core'],
      moved: [],
      scheduled: ['cli#1/2', 'cli#2/2', 'core'],
    }).filter((step) => step.name.startsWith('coverage '));
    expect(steps.map((step) => [step.name, step.command[4], step.partOf])).toEqual([
      ['coverage cli#1/2', 'cli#1/2', 'cli'],
      ['coverage cli#2/2', 'cli#2/2', 'cli'],
      ['coverage core', 'core', undefined],
    ]);
  });

  test('rerunCandidates: a changed test file, and the test files beside a changed source', () => {
    expect(
      rerunCandidates([
        'packages/db/src/pool-worker.ts',
        'packages/cli/src/a.test.ts',
        'packages/ui/src/b.tsx',
        'wiki/Home.md',
      ]),
    ).toEqual([
      'packages/cli/src/a.test.ts',
      'packages/db/src/pool-worker.test.ts',
      'packages/db/src/pool-worker.test.tsx',
      'packages/ui/src/b.test.ts',
      'packages/ui/src/b.test.tsx',
    ]);
  });

  test('rerunTargets: unit-suite files in a touched unit that exist, capped and counted', () => {
    const changed = [
      'packages/db/src/pool-worker.ts',
      'packages/db/src/client.live.test.ts',
      'packages/core/src/a.test.ts',
      'examples/dummy/packages/db/src/x.test.ts',
    ];
    const exists = (path: string) => !path.endsWith('.tsx');
    expect(rerunTargets(changed, ['db'], exists)).toEqual({
      paths: ['./packages/db/src/pool-worker.test.ts'],
      skipped: 0,
    });
    const many = Array.from(
      { length: PREFLIGHT_RERUN_CAP + 3 },
      (_, index) => `packages/db/src/f${String(index).padStart(2, '0')}.test.ts`,
    );
    const capped = rerunTargets(many, ['db'], () => true);
    expect(capped.paths.length).toBe(PREFLIGHT_RERUN_CAP);
    expect(capped.skipped).toBe(3);
  });

  test('preflightSteps: the rerun is one heavy test step, its bound in its name', () => {
    const rerun = { paths: ['./packages/db/src/pool-worker.test.ts'], skipped: 4 };
    const step = preflightSteps({ touched: ['db'], moved: [], rerun }).find((one) =>
      one.name.startsWith('rerun-each'),
    );
    expect(step?.command).toEqual([
      'bun',
      'test',
      '--rerun-each',
      String(PREFLIGHT_RERUN_EACH),
      './packages/db/src/pool-worker.test.ts',
    ]);
    expect(step?.kind).toBe('test');
    expect(step?.heavy).toBe(true);
    expect(step?.name).toBe(
      `rerun-each ${String(PREFLIGHT_RERUN_EACH)}: 1 file(s), 4 past the cap of ${String(PREFLIGHT_RERUN_CAP)}`,
    );
    const none = preflightSteps({ touched: ['db'], moved: [], rerun: { paths: [], skipped: 0 } });
    expect(none.some((one) => one.name.startsWith('rerun-each'))).toBe(false);
  });

  test('isOurs: a changed file or a touched unit counts; a teammate’s package does not', () => {
    const at = (where: string) => ({ code: 'X', cause: 'c', fix: 'f', at: where });
    expect(isOurs(at('packages/cli/src/a.ts:3'), ['cli'], [])).toBe(true);
    expect(isOurs(at('packages/cli'), ['cli'], [])).toBe(true);
    expect(isOurs(at('packages/core/src/a.ts:3'), ['cli'], [])).toBe(false);
    expect(isOurs(at('scripts/flake-hunt.ts:76'), ['cli'], [])).toBe(false);
    expect(isOurs(at('wiki/Home.md'), [], ['wiki/Home.md'])).toBe(true);
    expect(isOurs({ code: 'X', cause: 'c', fix: 'f' }, [], [])).toBe(true);
  });
});

describe('a step', () => {
  test('scriptDocument finds the document among stderr noise, and refuses a non-document', () => {
    expect(scriptDocument('warn: x\n{"ok":true,"findings":[]}')).toEqual({
      ok: true,
      findings: [],
    });
    expect(scriptDocument('{"ok":"yes"}')).toBeUndefined();
    expect(scriptDocument('{"ok":tru')).toBeUndefined();
    expect(scriptDocument('nothing')).toBeUndefined();
  });

  test('a red script with no finding, a crash and a red test each still name a finding', async () => {
    const [script] = preflightSteps({ touched: [], moved: [] });
    if (script === undefined) return expect.unreachable('no step planned');
    const quiet = await runStep('/', script, async () => result('{"ok":false,"findings":[]}', 1));
    expect(quiet.findings.map((finding) => finding.code)).toEqual(['X_PREFLIGHT_STEP_FAILED']);
    const crash = await runStep('/', script, async () => result('SyntaxError', 1));
    expect(crash.ok).toBe(false);
    expect(crash.findings[0]?.fix).toBe('bun run scripts/fix-prose.ts');
    const graph = preflightSteps({ touched: [], moved: ['packages/a/src/b.ts'] }).at(-1);
    if (graph === undefined) return expect.unreachable('no serve-graph step planned');
    expect((await runStep('/', graph, async () => result('1 fail', 1))).ok).toBe(false);
    expect((await runStep('/', graph, async () => result('1 pass'))).findings).toEqual([]);
  });

  // Pasted, a name with a `;` in it ran what stood after it.
  test('each word of the command a finding prints is one word to a shell', async () => {
    const path = './packages/db/src/a; touch owned $(id).test.ts';
    const rerun = { paths: [path], skipped: 0 };
    const step = preflightSteps({ touched: ['db'], moved: [], rerun }).at(-1);
    if (step === undefined) return expect.unreachable('no rerun planned');
    const red = await runStep('/', step, async () => result('(fail) x [1ms]', 1));
    expect(red.findings[0]?.fix).toBe(
      `bun test --rerun-each ${String(PREFLIGHT_RERUN_EACH)} '${path}'`,
    );
  });

  test('a green verdict of a process that ended with an error is no green step', async () => {
    const [script] = preflightSteps({ touched: [], moved: [] });
    if (script === undefined) return expect.unreachable('no step planned');
    const step = await runStep('/', script, async () =>
      result('{"ok":true,"findings":[]}\nerror: out of memory', 134),
    );
    expect(step.ok).toBe(false);
    expect(step.findings.map((finding) => finding.code)).toEqual(['X_PREFLIGHT_STEP_FAILED']);
    expect(step.findings[0]?.cause).toStartWith('fix-prose exited 134 after a green verdict: ');
  });

  test('a red test run names the tests that failed, each once, never only how many', async () => {
    const rerun = { paths: ['./packages/db/src/a.test.ts'], skipped: 0 };
    const step = preflightSteps({ touched: ['db'], moved: [], rerun }).at(-1);
    if (step === undefined) return expect.unreachable('no rerun planned');
    const failed = Array.from(
      { length: 7 },
      (_, at) => `(fail) case ${String(at)} [${String(at)}.10ms]`,
    );
    const said = ['(pass) fine', ...failed, '(fail) case 0 [9.99ms]', ' 8 fail', 'Ran 9 tests.'];
    const red = await runStep('/', step, async () => result(said.join('\n'), 1));
    expect(red.findings[0]?.cause).toEndWith(
      'exited 1: case 0; case 1; case 2; case 3; case 4 … and 2 more',
    );
  });

  // A finding is pasted into a thread or an agent's context: what a run printed is cut of its
  // credentials whole, before a case's name or the last lines are taken from it.
  test('no finding repeats a credential the run printed', async () => {
    const secret = 'sk-live-4f9a81c2';
    const rerun = { paths: ['./packages/db/src/a.test.ts'], skipped: 0 };
    const step = preflightSteps({ touched: ['db'], moved: [], rerun }).at(-1);
    const [script] = preflightSteps({ touched: [], moved: [] });
    if (step === undefined || script === undefined) return expect.unreachable('no step planned');
    const named = `(fail) connect API_KEY=${secret} [1.00ms]\n 1 fail\nRan 1 test.\ndone`;
    const last = `connect postgres://app:${secret}@db/app`;
    const runs = [
      await runStep('/', step, async () => result(named, 1)),
      await runStep('/', script, async () => result(last, 1)),
      await runStep('/', script, async () => ({ ...result(last, 1), code: null, timedOut: true })),
    ];
    for (const { findings } of runs) {
      expect(findings[0]?.cause).toContain('[redacted]');
      expect(JSON.stringify(findings)).not.toContain(secret);
    }
  });

  test('a step killed at its own limit says so: its name, the limit, the last it printed', async () => {
    const [script] = preflightSteps({ touched: [], moved: [] });
    if (script === undefined) return expect.unreachable('no step planned');
    let asked = 0;
    const killed = await runStep('/', script, async (_command, options) => {
      asked = options.timeoutMs;
      return {
        ...result('scanning\npackages/cli/src/a.ts'),
        ok: false,
        code: null,
        timedOut: true,
      };
    });
    expect(asked).toBe(script.timeoutMs);
    expect(killed.findings[0]?.code).toBe('X_SPAWN_TIMED_OUT');
    expect(killed.findings[0]?.cause).toBe(
      `fix-prose did not finish within ${String(script.timeoutMs)} ms and was killed; the last it printed: scanning / packages/cli/src/a.ts`,
    );
    // Also when it had printed its verdict and then hung: what it still did, nobody saw.
    const green = { ...result('{"ok":true,"findings":[]}', 1), code: null, timedOut: true };
    const hung = await runStep('/', script, async () => green);
    expect([hung.ok, hung.findings[0]?.code]).toEqual([false, 'X_SPAWN_TIMED_OUT']);
  });
});

// One owner for every repository: each is removed after the git that ran in it.
describe('the cheap ratchets, in one process', () => {
  const own = preflightSteps({ touched: [], moved: [] }).filter((step) => !step.heavy);
  const document = (script: string, findings: readonly unknown[] = []) =>
    JSON.stringify({ ok: findings.length === 0, script, summary: '', findings, data: { ms: 7 } });
  const finding = { code: 'X_FIX_PROSE', cause: 'c', fix: 'f', at: 'packages/cli/src/a.ts:1' };

  test('one command answers for all of them, each with its own verdict, time and findings', async () => {
    const ran: string[] = [];
    const steps = await runCheap('/', own, async (command) => {
      ran.push(command.join(' '));
      const lines = own.map(({ name }) => document(name, name === 'fix-prose' ? [finding] : []));
      return result(`warn: noise\n${lines.join('\n')}`);
    });
    expect(ran).toEqual([
      `bun run scripts/preflight-ratchets.ts ${own.map((step) => step.name).join(' ')}`,
    ]);
    expect(steps.map((step) => [step.name, step.ok, step.ms])).toEqual(
      own.map((step) => [step.name, step.name !== 'fix-prose', 7]),
    );
    expect(steps[0]?.findings).toEqual([finding]);
  });

  // The batch exits 1 for a red check. For anything else it says no word of, none of it is believed.
  test('an exit the verdicts do not explain has each of them run alone', async () => {
    const asked = async (lines: readonly string[], code: number): Promise<number> => {
      let alone = 0;
      await runCheap('/', own, async (command) => {
        if (command.includes('scripts/preflight-ratchets.ts'))
          return result(lines.join('\n'), code);
        alone += 1;
        return result('{"ok":true,"findings":[]}');
      });
      return alone;
    };
    const green = own.map(({ name }) => document(name));
    expect(await asked(green, 0)).toBe(0);
    expect(await asked(green, 1)).toBe(own.length);
    // Explained: by the one that is red, and by the one that gave no verdict.
    expect(await asked([document('fix-prose', [finding]), ...green.slice(1)], 1)).toBe(0);
    expect(await asked(green.slice(1), 1)).toBe(1);
  });

  test('one it did not answer for is run alone, so a crash keeps its own finding', async () => {
    const ran: string[] = [];
    const steps = await runCheap('/', own, async (command) => {
      ran.push(command.join(' '));
      if (!command.includes('scripts/preflight-ratchets.ts')) return result('SyntaxError', 1);
      return result(
        own.flatMap(({ name }) => (name === 'node-imports' ? [] : document(name))).join('\n'),
      );
    });
    expect(ran.slice(1)).toEqual(['bun run scripts/node-imports.ts --json']);
    const alone = steps.find((step) => step.name === 'node-imports');
    expect(alone?.findings.map((one) => one.code)).toEqual(['X_PREFLIGHT_STEP_FAILED']);
    expect(steps.map((step) => step.name)).toEqual(own.map((step) => step.name));
  });

  // A batch killed at its deadline answers for none of them: one after another they took as long as
  // all twelve together, and preflight had always run four at a time.
  test('those it did not answer for run four at a time, and are told in plan order', async () => {
    let running = 0;
    let most = 0;
    const told: string[] = [];
    const steps = await runCheap(
      '/',
      own,
      async (command) => {
        if (command.includes('scripts/preflight-ratchets.ts')) return result(document('test-slow'));
        running += 1;
        most = Math.max(most, running);
        // The later in the plan, the sooner it ends.
        const at = own.findIndex((step) => command.includes(`scripts/${step.name}.ts`));
        for (let turn = own.length - at; turn > 0; turn -= 1) await Promise.resolve();
        running -= 1;
        return result('{"ok":true,"findings":[]}');
      },
      (step) => {
        told.push(step.name);
        return step;
      },
    );
    expect(most).toBe(4);
    expect(told).toEqual(own.map((step) => step.name));
    expect(steps.map((step) => step.name)).toEqual(told);
    expect(steps.every((step) => step.ok)).toBe(true);
  });

  test('a document that is red and names nothing is not believed: its own run answers', async () => {
    const ran: string[] = [];
    const steps = await runCheap('/', own, async (command) => {
      ran.push(command.join(' '));
      if (!command.includes('scripts/preflight-ratchets.ts'))
        return result(document('fix-prose', [finding]), 1);
      const silent = '{"ok":false,"script":"fix-prose","findings":[]}';
      return result([silent, ...own.slice(1).map(({ name }) => document(name))].join('\n'), 1);
    });
    expect(ran.slice(1)).toEqual(['bun run scripts/fix-prose.ts --json']);
    expect(steps[0]).toEqual({ name: 'fix-prose', ok: false, ms: 5, findings: [finding] });
    expect(steps.slice(1).every((step) => step.ok)).toBe(true);
  });
});

describe('preflight, over a real diff', () => {
  test('runs the steps for the touched unit only, and the verdict is its own findings', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/cli/src/a.ts`, '2;\n');
    const ran: string[] = [];
    const runner: StepRunner = async (command) => {
      ran.push(command.join(' '));
      // A teammate's red in core: printed, never the verdict.
      return command.includes('scripts/fix-prose.ts')
        ? result(
            '{"ok":false,"findings":[{"code":"X_FIX_PROSE","cause":"c","fix":"f","at":"packages/core/src/a.ts:1"}]}',
            1,
          )
        : result('{"ok":true,"findings":[]}');
    };
    const green = await preflight(dir, runner);
    expect(green.touched).toEqual(['cli']);
    expect(ran).toContain('bun run scripts/coverage-gate.ts --package cli --json');
    expect(ran.some((command) => command.includes('--package core'))).toBe(false);
    expect(ran.some((command) => command.includes(SERVE_GRAPH_TEST))).toBe(false);
    // A module-level memo passes one run and fails the second: the sibling test runs twice.
    expect(ran).toContain(
      `bun test --rerun-each ${String(PREFLIGHT_RERUN_EACH)} ./packages/cli/src/a.test.ts`,
    );
    expect(green.rerun).toEqual({ paths: ['./packages/cli/src/a.test.ts'], skipped: 0 });
    expect(green.ok).toBe(true);
    expect(green.elsewhere.map((finding) => finding.code)).toEqual(['X_FIX_PROSE']);
    expect(green.notices.map((finding) => finding.code)).toEqual(['X_CHANGELOG_UNRELEASED_EMPTY']);

    // The same red, now in the unit this diff touched, decides it.
    await Bun.write(`${dir}/packages/core/src/b.ts`, '3;\n');
    const red = await preflight(dir, runner);
    expect(red.ok).toBe(false);
    expect(red.ours.map((finding) => finding.code)).toEqual(['X_FIX_PROSE']);
    expect(ran.some((command) => command.includes(SERVE_GRAPH_TEST))).toBe(true);
  });

  test('paths narrow the diff: a teammate’s unit is neither run nor counted', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/cli/src/a.ts`, '2;\n');
    await Bun.write(`${dir}/packages/core/src/a.ts`, '2;\n');
    const ran: string[] = [];
    const scoped = await preflight(
      dir,
      async (command) => {
        ran.push(command.join(' '));
        return result('{"ok":true,"findings":[]}');
      },
      ['packages/cli/'],
    );
    expect(scoped.touched).toEqual(['cli']);
    expect(ran.some((command) => command.includes('--package core'))).toBe(false);
  });

  test('./packages/cli and the absolute path are the same place as packages/cli', async () => {
    // `./` is how every `bun test` path is spelt here; it matched no changed path, so the run
    // answered green over a diff it had not looked at.
    const dir = await repo();
    await Bun.write(`${dir}/packages/cli/src/a.ts`, '2;\n');
    const quiet: StepRunner = async () => result('{"ok":true,"findings":[]}');
    // A dot inside the path named a directory that exists and no path the diff has.
    for (const path of [
      './packages/cli',
      `${dir}/packages/cli/`,
      './packages/cli/src/a.ts',
      'packages/./cli',
      'packages//cli',
      `${dir}/packages/./cli`,
    ])
      expect((await preflight(dir, quiet, [path])).touched, path).toEqual(['cli']);
  });

  test('the root, as . or in full, is the whole diff', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/cli/src/a.ts`, '2;\n');
    await Bun.write(`${dir}/packages/core/src/a.ts`, '2;\n');
    const quiet: StepRunner = async () => result('{"ok":true,"findings":[]}');
    for (const path of ['.', './', dir, `${dir}/`]) {
      const whole = await preflight(dir, quiet, [path]);
      expect(whole.touched, path).toEqual(['cli', 'core']);
      expect(whole.unchanged, path).toEqual([]);
    }
  });

  test('a path that names nothing here is refused before any step runs', async () => {
    const dir = await repo();
    await Bun.write(`${dir}/packages/cli/src/a.ts`, '2;\n');
    const never: StepRunner = async () => expect.unreachable('a step ran');
    const refused = await preflight(dir, never, ['packages/cli', 'packages/cii']);
    expect(refused.ok).toBe(false);
    expect(refused.ours.map((finding) => finding.code)).toEqual(['X_CLI_BAD_FLAG']);
    expect(refused.ours[0]?.cause).toContain('packages/cii');
    expect(refused.ours[0]?.cause).not.toContain('packages/cli,');
    // Outside the checkout, though a file of that name is inside it: `/tmp/foo` read as `tmp/foo`.
    // And a `..`, which behind a symlink is another folder than its spelling says.
    await Bun.write(`${dir}/tmp/foo`, 'inside\n');
    await git(dir, 'add', 'tmp/foo');
    await git(dir, 'commit', '-qm', 'foo');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    for (const path of [
      '/tmp/foo',
      '..',
      'packages/../..',
      'packages/core/../cli',
      `${dir}/../x`,
    ]) {
      const outside = await preflight(dir, never, [path]);
      expect(
        outside.ours.map((finding) => finding.code),
        path,
      ).toEqual(['X_CLI_BAD_FLAG']);
      expect(outside.ours[0]?.cause, path).toContain(path);
    }
  });

  test('a deleted path still narrows the diff, and an unchanged one is said to be', async () => {
    const dir = await repo();
    await Bun.file(`${dir}/packages/cli/src/a.ts`).delete();
    const quiet: StepRunner = async () => result('{"ok":true,"findings":[]}');
    const scoped = await preflight(dir, quiet, ['packages/cli/src/a.ts', 'packages/core']);
    expect(scoped.touched).toEqual(['cli']);
    expect(scoped.unchanged).toEqual(['packages/core']);
  });

  test('a missing toolchain is refused with the install fix before any step runs', async () => {
    // Without `bun install`, test-typecheck-gate's X_TEST_TYPECHECK_UNSCANNED pointed at a file
    // this diff never touched, so it landed under "elsewhere, not counted" and preflight was green.
    const dir = await repo();
    await Bun.write(`${dir}/packages/cli/src/a.ts`, '2;\n');
    await Bun.file(`${dir}/node_modules/.bin/tsc`).delete();
    const refused = await preflight(dir, async () => expect.unreachable('a step ran'));
    expect(refused.ok).toBe(false);
    expect(refused.steps).toEqual([]);
    expect(refused.ours.map((finding) => finding.code)).toEqual(['X_PREFLIGHT_TOOLCHAIN_MISSING']);
    expect(refused.ours[0]?.cause).toContain('node_modules/.bin/tsc');
    expect(refused.ours[0]?.cause).not.toContain('biome');
    expect(refused.ours[0]?.fix).toContain('bun install');
  });

  test('no origin/main is refused, never read as nothing changed', async () => {
    const dir = await repo();
    await git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    const refused = await preflight(dir, async () => expect.unreachable('a step ran'));
    expect(refused.ok).toBe(false);
    expect(refused.ours.map((finding) => finding.code)).toEqual(['X_PREFLIGHT_BASE_MISSING']);
  });
});
