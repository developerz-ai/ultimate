// `bun run preflight`: which steps a diff earns, which findings are its own, and the one verdict —
// proved over a throwaway git repository with a recording runner, so no step really runs.

import { afterAll, describe, expect, test } from 'bun:test';
// why: `Bun.file(…).exists()` is async, and the plan is handed a plain predicate.
import { existsSync } from 'node:fs';
import { UNIT_TIMEOUT_MS } from './lib/coverage-schedule';
import { LONG_RUN_TIMEOUT_MS, repoRoot } from './lib/run';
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
      '--jobs',
      '4',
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

  test('a file that something is generated from brings the test that holds the two together', () => {
    const exists = (path: string) => existsSync(`${repoRoot()}/${path}`);
    const of = (path: string, touched: string) => rerunTargets([path], [touched], exists).paths;
    // The test is the unit's own, or stands in one that the diff does not touch.
    expect(of('packages/cli/src/templates/guard-raw-fetch.ts', 'cli')).toEqual([
      './packages/cli/src/guards-vendored.test.ts',
      './packages/cli/src/templates/guard-raw-fetch.test.ts',
      './scripts/template-codemods.test.ts',
    ]);
    expect(of('scripts/lib/script-error.ts', 'scripts')).toEqual(['./scripts/guards-doc.test.ts']);
    expect(of('packages/core/src/secret.ts', 'core')).not.toContain('./scripts/guards-doc.test.ts');
    // In a large diff it is the files beside a source that the cap leaves out.
    const many = Array.from(
      { length: PREFLIGHT_RERUN_CAP + 3 },
      (_, index) => `packages/cli/src/f${String(index).padStart(2, '0')}.test.ts`,
    );
    const large = rerunTargets(
      [...many, 'packages/cli/src/templates/guard-raw-fetch.ts'],
      ['cli'],
      () => true,
    );
    expect(large.paths).toHaveLength(PREFLIGHT_RERUN_CAP);
    expect(large.paths).toContain('./packages/cli/src/guards-vendored.test.ts');
    expect(large.paths).toContain('./scripts/template-codemods.test.ts');
    expect(large.paths).toEqual([...large.paths].sort());
    // The 23, the guard's own two and the two readers.
    expect(large.skipped).toBe(PREFLIGHT_RERUN_CAP + 7 - PREFLIGHT_RERUN_CAP);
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
    expect(ran).toContain('bun run scripts/coverage-gate.ts --package cli --jobs 4 --json');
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
