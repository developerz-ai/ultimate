// `x verify --changed`: the flags it reads, what it refuses before git runs, and the run it narrows
// to — the steps the diff's files select, announced as NOT A GATE RUN with `data.changed`.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { TEMP_TREE_GIT_ENV, tempTrees } from '@ultimat3/testing';
import type { Runner } from './exec';
import { exec } from './exec';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { thrownBy } from './thrown-by-fixture';
import { changedScope, readChangedRun, withChangedData } from './verify-changed-scope';
import { runVerify } from './verify-run';
import type { VerifyStep } from './verify-step';
import { VERIFY_STEP_NAMES } from './verify-step';

const trees = tempTrees();
afterAll(() => trees.dispose());

const argsFor = (argv: readonly string[]) => parseArgs(argv, SPECS);

/** A git that answers a fixed checkout root and diff, and records what it was asked. */
const git = (root: string, diff: readonly string[]): { runner: Runner; calls: string[] } => {
  const calls: string[] = [];
  const runner: Runner = async (argv) => {
    calls.push(argv.join(' '));
    // A clone: `origin/HEAD` points at `origin/main`, which is what an unflagged run diffs against.
    const stdout = argv.includes('--show-toplevel')
      ? `${root}\n`
      : argv[1] === 'symbolic-ref'
        ? 'origin/main\n'
        : argv[1] === 'diff'
          ? diff.map((path) => `${path}\0`).join('')
          : 'abc\n';
    return { ok: true, code: 0, stdout, stderr: '', command: [...argv], durationMs: 1 };
  };
  return { runner, calls };
};

/** An `appTestScope` answer: the graph read every test named here, and these were reached. */
const scopeOf = (tests: readonly string[], known: readonly string[] = tests, app = '/app') => ({
  app,
  known: [...known, 'apps/web/x.live.test.ts'],
  changed: 1,
  tests,
  all: false,
  forcing: [],
});

const noFacts = async () => ({ driftReach: new Set<string>(), known: new Set<string>() });

describe('unit · --changed is read, and refused beside another narrowing', () => {
  test('no --changed reads nothing', () => {
    expect(readChangedRun(argsFor(['verify']), undefined)).toBe(false);
    expect(readChangedRun(argsFor(['verify', '--changed']), undefined)).toBe(true);
  });

  test('--changed with --only is two narrowings, refused with the run that works', () => {
    const failure = thrownBy(() =>
      readChangedRun(argsFor(['verify', '--changed', '--only', 'lint']), ['lint']),
    );
    expect(failure.code).toBe('X_CLI_BAD_FLAG');
    expect(failure.fix).toBe('x verify --changed --json');
  });

  test('--base or --dirty without --changed narrows nothing, and is refused', () => {
    for (const argv of [
      ['verify', '--base', 'main'],
      ['verify', '--dirty'],
    ]) {
      const failure = thrownBy(() => readChangedRun(argsFor(argv), undefined));
      expect(failure.code).toBe('X_CLI_BAD_FLAG');
      expect(failure.fix).toContain('x verify --changed');
    }
  });
});

describe('unit · a stray --base is handed back screened', () => {
  // The fix is pasted into a shell: a ref is the caller's text, and `main;id` must stay one word.
  test('a hostile ref never reaches the fix; a plain one is handed back as typed', () => {
    const hostile = thrownBy(() =>
      readChangedRun(argsFor(['verify', '--base', 'main;id']), undefined),
    );
    expect(hostile.fix).toBe('x verify --changed --base <ref> --json');
    const plain = thrownBy(() =>
      readChangedRun(argsFor(['verify', '--base', 'origin/next']), undefined),
    );
    expect(plain.fix).toBe('x verify --changed --base origin/next --json');
    const dirty = thrownBy(() => readChangedRun(argsFor(['verify', '--dirty']), undefined));
    expect(dirty.fix).toBe('x verify --changed --dirty --json');
  });
});

describe('unit · the diff picks the steps', () => {
  const root = trees.make('verify-changed-');

  test('a docs-only diff selects the doc steps, each naming the file', async () => {
    const { runner, calls } = git(root, ['docs/a.md']);
    const scope = await changedScope({
      runner,
      root,
      args: argsFor(['verify', '--changed']),
      facts: noFacts,
    });
    expect(scope.plan.steps.map((step) => step.name)).toEqual([
      'package-shape',
      'errors',
      'unit',
      'manifest',
      'roadmap',
    ]);
    // The remote-tracking default branch, never local `main`: a checkout nobody pulls has a stale
    // one, and the diff would count what origin already merged as this branch's work.
    expect(calls).toContain('git diff --name-only -z origin/main...HEAD');
    expect(scope.selection.base).toBe('origin/main');
  });

  test('--base and --dirty reach git exactly as x affected sends them', async () => {
    const { runner, calls } = git(root, []);
    await changedScope({
      runner,
      root,
      args: argsFor(['verify', '--changed', '--base', 'next', '--dirty']),
      facts: noFacts,
    });
    expect(calls).toContain('git diff --name-only -z next...HEAD');
    expect(calls).toContain('git diff --name-only -z HEAD');
    // An explicit --base asks git nothing about the default.
    expect(calls.some((call) => call.includes('symbolic-ref'))).toBe(false);
  });

  test('an app below the checkout root sees a file outside it as outside, and runs everything', async () => {
    const { runner } = git(join(root, '..'), ['other/thing.ts']);
    const scope = await changedScope({
      runner,
      root,
      args: argsFor(['verify', '--changed']),
      facts: noFacts,
    });
    expect(scope.plan.files[0]?.rule).toBe('outside');
  });

  test('the result carries data.changed beside what the run already reported', () => {
    const result = withChangedData(
      { ok: true, command: 'verify', summary: 's', data: { notAGateRun: true } },
      {
        selection: { base: 'main', dirty: false },
        plan: {
          files: [{ path: 'docs/a.md', rule: 'doc' }],
          steps: [{ name: 'unit', files: ['docs/a.md'] }],
        },
        tests: { scope: scopeOf(['docs/a.test.ts']), whole: [], kept: ['docs/a.test.ts'] },
        forcing: [],
      },
    );
    expect(result.data).toEqual({
      notAGateRun: true,
      changed: {
        base: 'main',
        dirty: false,
        files: [{ path: 'docs/a.md', rule: 'doc' }],
        steps: [{ name: 'unit', files: ['docs/a.md'] }],
        tests: { all: false, files: ['docs/a.test.ts'], whole: [] },
      },
    });
    expect(result.lines?.some((line) => line.includes('unit') && line.includes('docs/a.md'))).toBe(
      true,
    );
  });
});

describe('unit · the suites run the tests the diff reaches', () => {
  test('a selection drops the suites it does not reach and rides on the scope', async () => {
    const root = trees.make('verify-changed-tests-');
    const { runner } = git(root, ['apps/web/site/page.tsx']);
    const scope = await changedScope({
      runner,
      root,
      args: argsFor(['verify', '--changed']),
      facts: async () => ({ driftReach: new Set(), known: new Set(['apps/web/site/page.tsx']) }),
      tests: async () => scopeOf(['apps/web/site/page.test.ts'], undefined, root),
      discover: async () => ['apps/web/site/page.test.ts', 'apps/web/x.live.test.ts'],
    });
    expect(scope.tests?.scope.tests).toEqual(['apps/web/site/page.test.ts']);
    const names = scope.plan.steps.map((step) => step.name);
    expect(names).toContain('unit');
    expect(names).not.toContain('live');
  });

  test('a changed file that forced every test keeps every suite', async () => {
    const root = trees.make('verify-changed-tests-');
    const { runner } = git(root, ['apps/web/site/page.tsx']);
    const scope = await changedScope({
      runner,
      root,
      args: argsFor(['verify', '--changed']),
      facts: async () => ({ driftReach: new Set(), known: new Set(['apps/web/site/page.tsx']) }),
      tests: async () => ({ ...scopeOf([]), all: true, forcing: ['bunfig.toml'] }),
      discover: async () => [],
    });
    expect(scope.tests).toBeUndefined();
    expect(scope.plan.steps.map((step) => step.name)).toContain('live');
  });
});

describe('unit · a test the module graph never read is kept, never dropped', () => {
  test('bin/setup.test.ts, the only unit test and unmapped, keeps the unit step', async () => {
    const root = trees.make('verify-changed-unmapped-');
    const { runner } = git(root, ['apps/web/site/page.tsx']);
    const scope = await changedScope({
      runner,
      root,
      args: argsFor(['verify', '--changed']),
      facts: async () => ({ driftReach: new Set(), known: new Set(['apps/web/site/page.tsx']) }),
      tests: async () => scopeOf([], [], root),
      discover: async () => ['bin/setup.test.ts'],
    });
    expect(scope.plan.steps.map((step) => step.name)).toContain('unit');
    expect(scope.tests?.kept).toEqual(['bin/setup.test.ts']);
  });
});

// A syntax error in service.ts, not committed: `✓ NOT A GATE RUN — all 0 steps passed in 0ms`.
describe('unit · an uncommitted edit --changed does not count', () => {
  /** A real checkout with one commit, `edit` in the working tree, and its `--changed` answer. */
  const changedOver = async (edit: Readonly<Record<string, string>>, ...flags: string[]) => {
    const root = trees.make('x-changed-dirty-');
    const run = async (...args: string[]) => {
      const done = await exec(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: root,
        env: { ...TEMP_TREE_GIT_ENV },
      });
      if (!done.ok) expect.unreachable(`git ${args.join(' ')}: ${done.stderr}`);
    };
    await Bun.write(join(root, 'apps/web/service.ts'), 'export const a = 1;\n');
    await run('init', '-q', '-b', 'main');
    await run('add', '.');
    await run('commit', '-q', '-m', 'one');
    for (const [path, text] of Object.entries(edit)) await Bun.write(join(root, path), text);
    const args = argsFor(['verify', '--changed', '--base', 'HEAD', ...flags]);
    const scope = await changedScope({ runner: exec, root, args, facts: noFacts });
    const only = scope.plan.steps.map((step) => step.name);
    const steps = VERIFY_STEP_NAMES.map(
      (name): VerifyStep => ({
        name,
        summary: name,
        run: async () => ({ ok: true, findings: [] }),
      }),
    );
    return withChangedData(await runVerify(steps, { root, runner: exec, only }), scope);
  };
  const BROKEN = { 'apps/web/service.ts': 'export const a = ;\n', 'apps/web/new.ts': 'x\n' };

  test('the summary counts the files left out and names the flag; still exit 0', async () => {
    const result = await changedOver(BROKEN);
    expect(result.exitCode).toBe(0);
    expect(result.summary).not.toContain('steps passed');
    expect(result.summary).toContain('no step ran, so nothing was checked');
    expect(result.summary).toContain('2 uncommitted file(s) not counted: add --dirty');
    expect(result.lines?.join('\n')).toContain('apps/web/new.ts, apps/web/service.ts');
    expect(result.data).toMatchObject({
      changed: { dirty: false, uncommitted: ['apps/web/new.ts', 'apps/web/service.ts'] },
    });
  });

  test('--dirty counts them, and a clean tree has nothing to say', async () => {
    const counted = await changedOver(BROKEN, '--dirty');
    expect(counted.summary).toContain('steps passed');
    expect(counted.summary).not.toContain('uncommitted');
    const clean = await changedOver({});
    expect(clean.summary).toContain('no step ran');
    expect(clean.summary).not.toContain('uncommitted');
  });
});
