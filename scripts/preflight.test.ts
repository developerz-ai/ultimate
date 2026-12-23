// `bun run preflight`: which steps a diff earns, which findings are its own, and the one verdict —
// proved over a throwaway git repository with a recording runner, so no step really runs.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun writes no file times; a stale document is one with an old mtime.
import { utimesSync } from 'node:fs';
import { TEMP_TREE_GIT_ENV, tempTrees } from '../packages/testing/src/temp-tree';
import { renderWeights, WEIGHTS_FILE } from './lib/ci/test-weights';
import type { PartDocument, UnitPart } from './lib/coverage-parts';
import { PARTS_DIR, partDocument, partFile, partName } from './lib/coverage-parts';
import { UNIT_TIMEOUT_MS } from './lib/coverage-schedule';
import { unitPlan } from './lib/coverage-units';
import type { RunResult } from './lib/run';
import { LONG_RUN_TIMEOUT_MS, run } from './lib/run';
import type { StepRunner } from './preflight';
import { preflight, runStep, scriptDocument } from './preflight';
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
  TOOLCHAIN_BINS,
  touchedUnits,
} from './preflight-plan';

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

const result = (output: string, code = 0): RunResult => ({
  command: [],
  code,
  ok: code === 0,
  output,
  durationMs: 5,
  timedOut: false,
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
  });
});

// One owner for every repository: each is removed after the git that ran in it.
const trees = tempTrees();
afterAll(() => trees.dispose());

const git = async (cwd: string, ...args: string[]) => {
  const ran = await run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: { ...Bun.env, ...TEMP_TREE_GIT_ENV },
  });
  if (!ran.ok) expect.unreachable(`git ${args.join(' ')}: ${ran.output}`);
};

async function repo(): Promise<string> {
  const dir = trees.make('preflight-');
  await git(dir, 'init', '-q', '-b', 'work');
  for (const pkg of ['cli', 'core']) await Bun.write(`${dir}/packages/${pkg}/src/a.ts`, '1;\n');
  await Bun.write(`${dir}/packages/cli/src/a.test.ts`, '// beside a.ts\n');
  await Bun.write(`${dir}/CHANGELOG.md`, '# Changelog\n\n## [Unreleased]\n\nNothing yet.\n');
  await Bun.write(`${dir}/.gitignore`, 'node_modules/\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'base');
  await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  // The toolchain an installed checkout has; untracked, as `node_modules` is.
  for (const bin of TOOLCHAIN_BINS) await Bun.write(`${dir}/${bin}`, '');
  return dir;
}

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

describe('a unit cut into parts', () => {
  /** `core`, which no coverage pin names, heavy enough by its weights to be cut in two. */
  const cutRepo = async (): Promise<{ dir: string; plan: readonly UnitPart[] }> => {
    const dir = await repo();
    for (const name of ['a', 'b'])
      await Bun.write(`${dir}/packages/core/src/${name}.test.ts`, '// one part\n');
    const files = {
      'packages/core/src/a.test.ts': 1_000_000,
      'packages/core/src/b.test.ts': 1_000_000,
    };
    await Bun.write(
      `${dir}/${WEIGHTS_FILE}`,
      renderWeights({ measuredAt: '2026-01-01T00:00:00Z', source: 'a fixture', files }),
    );
    await Bun.write(`${dir}/packages/core/src/a.ts`, '2;\n');
    const plan = unitPlan(dir, 'core');
    expect(plan.map(partName)).toEqual(['core#1/2', 'core#2/2']);
    return { dir, plan };
  };
  /** What the gate leaves for one part: `a.ts`, its `hit` lines run and its `miss` lines not. */
  const doc = (part: UnitPart, hit: number[], miss: number[]): PartDocument =>
    partDocument(
      part,
      { 'packages/core/src/a.ts': { hit, miss, funcsFound: 1, funcsHit: 1 } },
      { seconds: 9, workers: 4 },
    );
  /** The gate over one part: writes what `docs` holds for it, or answers red. */
  const gate =
    (dir: string, docs: Readonly<Record<string, PartDocument | 'red'>>): StepRunner =>
    async (command) => {
      const one = docs[command[4] ?? ''];
      if (one === 'red') {
        return result(
          '{"ok":false,"findings":[{"code":"X_TEST_FAILED","cause":"c","fix":"f","at":"packages/core"}]}',
          1,
        );
      }
      if (one !== undefined)
        await Bun.write(`${dir}/${PARTS_DIR}/${partFile(one)}`, JSON.stringify(one));
      return result('{"ok":true,"findings":[]}');
    };
  const coverage = (steps: readonly { readonly name: string; readonly ok: boolean }[]) =>
    steps.filter((step) => step.name.startsWith('coverage')).map((step) => [step.name, step.ok]);

  test('every part is its own verdict, said as it settles, and the unit is judged on the fold', async () => {
    const { dir, plan } = await cutRepo();
    const [one, two] = plan as [UnitPart, UnitPart];
    const said: string[] = [];
    // Neither part covers `a.ts` alone; together they do.
    const docs = { 'core#1/2': doc(one, [1], [2]), 'core#2/2': doc(two, [2], [1]) };
    const green = await preflight(dir, gate(dir, docs), [], (step) => said.push(step.name));
    expect(green.ours).toEqual([]);
    expect(coverage(green.steps)).toEqual([
      ['coverage core#1/2', true],
      ['coverage core#2/2', true],
      ['coverage core', true],
    ]);
    expect(said).toEqual(green.steps.map((step) => step.name));
    // And the bar is the whole unit's: a line no part reached is a red fold over green parts.
    const short = { ...docs, 'core#2/2': doc(two, [], [1, 2]) };
    const red = await preflight(dir, gate(dir, short));
    expect(coverage(red.steps).at(-1)).toEqual(['coverage core', false]);
    expect(red.ours.map((finding) => finding.code)).toEqual(['X_COVERAGE_BELOW']);
  });

  test('a red part keeps the others’ verdicts, and the unit is said unjudged, never green', async () => {
    const { dir, plan } = await cutRepo();
    const [one] = plan as [UnitPart, UnitPart];
    const red = await preflight(
      dir,
      gate(dir, { 'core#1/2': doc(one, [1, 2], []), 'core#2/2': 'red' }),
    );
    expect(coverage(red.steps)).toEqual([
      ['coverage core#1/2', true],
      ['coverage core#2/2', false],
      ['coverage core', false],
    ]);
    expect(red.steps.find((step) => step.name === 'coverage core')?.note).toBe(
      'not judged: core#2/2 is red',
    );
    expect(red.ours.map((finding) => finding.code)).toEqual(['X_TEST_FAILED']);
  });

  test('a document an earlier run left is not this run’s part', async () => {
    const { dir, plan } = await cutRepo();
    const [one, two] = plan as [UnitPart, UnitPart];
    const old = `${dir}/${PARTS_DIR}/${partFile(two)}`;
    await Bun.write(old, JSON.stringify(doc(two, [1, 2], [])));
    utimesSync(old, new Date(0), new Date(0));
    const red = await preflight(dir, gate(dir, { 'core#1/2': doc(one, [1, 2], []) }));
    expect(red.ours.map((finding) => finding.code)).toEqual(['X_COVERAGE_UNMEASURED']);
    expect(red.ours[0]?.cause).toContain('core#2/2');
  });
});
