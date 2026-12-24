// How much of the gate one run of `ci.yml` owes, decided by the `scope` step — executed here with a
// stand-in `gh` and `bunx` over real git repositories, because a wrong `prose` or `tested` is a red
// tree reported green, and a workflow step is otherwise only ever tested in production.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no chmod, mkdir or rename.
import { chmod, mkdir, rename } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { dirname, join } from 'node:path';
import { TEMP_TREE_GIT_ENV, TEMP_TREE_GIT_TIMEOUT_MS, tempTree } from '@ultimat3/testing';
import { YAML } from 'bun';
import { classifyChange, stepsOfChange } from '../../verify-changed';
import { names } from '../naming';
import { CI_WORKFLOW_PATH, githubFiles } from './ci.yml';

// Each case spawns a few dozen `git`s: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

interface Step {
  readonly id?: string;
  readonly if?: string;
  readonly run?: string;
  readonly shell?: string;
  readonly env?: Readonly<Record<string, string>>;
}
interface Job {
  readonly if?: string;
  readonly needs?: string | readonly string[];
  readonly permissions?: Readonly<Record<string, string>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly steps?: readonly Step[];
}

const job = (name: string): Job => {
  const text = String(
    githubFiles(names('ledger-demo')).find((file) => file.path === CI_WORKFLOW_PATH)?.contents,
  );
  const doc = YAML.parse(text) as { readonly jobs?: Readonly<Record<string, Job>> };
  return doc.jobs?.[name] ?? expect.unreachable(`no ${name} job`);
};
const expr = (body: string): string => ['$', '{{ ', body, ' }}'].join('');
const scopeStep = (): Step =>
  job('plan').steps?.find((step) => step.id === 'scope') ?? expect.unreachable('no scope step');

/** `gh` and `bunx`, each logging its call: the green runs' commits, and `x ci tested`'s document. */
const FAKE_GH = `#!/usr/bin/env bash
printf 'gh %s\\n' "$*" >> "$CALLS"
[ -z "$GH_FAILS" ] || exit 1
[ "$1" != api ] || printf '%s\\n' $GREEN
`;
const FAKE_BUNX = `#!/usr/bin/env bash
printf 'bunx %s\\n' "$*" >> "$CALLS"
printf '%s\\n' "$TESTED"
[ -z "$BUNX_FAILS" ] || exit 1
`;

describe.skipIf(process.platform === 'win32')('unit · the scope step, executed', () => {
  const tree = tempTree('ci-scope-');
  afterAll(() => tree.dispose());
  let made = 0;

  const git = (cwd: string, ...args: string[]): string => {
    const run = Bun.spawnSync(['git', ...args], {
      cwd,
      env: { ...Bun.env, ...TEMP_TREE_GIT_ENV },
      timeout: TEMP_TREE_GIT_TIMEOUT_MS,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (run.exitCode !== 0) expect.unreachable(`git ${args.join(' ')}: ${run.stderr.toString()}`);
    return run.stdout.toString().trim();
  };

  /** A repository on `main`, and a way to commit files to it (`undefined` deletes). */
  const repo = async () => {
    made += 1;
    const dir = join(tree.path, `repo-${String(made)}`);
    const origin = join(dir, 'origin');
    await mkdir(origin, { recursive: true });
    git(origin, 'init', '-q', '-b', 'main');
    for (const [key, value] of [
      ['uploadpack.allowFilter', 'true'],
      ['uploadpack.allowAnySHA1InWant', 'true'],
    ] as const) {
      git(origin, 'config', key, value);
    }
    const commit = async (files: Readonly<Record<string, string>>): Promise<string> => {
      for (const [path, text] of Object.entries(files)) await Bun.write(join(origin, path), text);
      git(origin, 'add', '-A');
      git(origin, 'commit', '-q', '-m', 'work');
      return git(origin, 'rev-parse', 'HEAD');
    };
    const move = async (from: string, to: string): Promise<string> => {
      await mkdir(dirname(join(origin, to)), { recursive: true });
      await rename(join(origin, from), join(origin, to));
      return commit({});
    };
    return { dir, origin, commit, move };
  };

  /** The step, in the checkout a runner has: one commit deep, no credential kept. */
  const decide = async (
    at: { readonly dir: string; readonly origin: string },
    over: {
      readonly green?: readonly string[];
      readonly event?: string;
      readonly attempt?: string;
      readonly tested?: string;
      readonly ghFails?: boolean;
      readonly bunxFails?: boolean;
    } = {},
  ) => {
    made += 1;
    const box = join(at.dir, `run-${String(made)}`);
    git(at.dir, 'clone', '-q', '--depth=1', `file://${at.origin}`, join(box, 'checkout'));
    for (const [name, text] of [
      ['gh', FAKE_GH],
      ['bunx', FAKE_BUNX],
    ] as const) {
      await Bun.write(join(box, name), text);
      await chmod(join(box, name), 0o755);
    }
    const calls = join(box, 'calls.log');
    const output = join(box, 'output');
    for (const file of [calls, output]) await Bun.write(file, '');
    const child = tree.track(
      Bun.spawn(['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', scopeStep().run ?? ''], {
        cwd: join(box, 'checkout'),
        env: {
          PATH: `${box}:${process.env['PATH'] ?? ''}`,
          HOME: box,
          CALLS: calls,
          GREEN: (over.green ?? []).join(' '),
          TESTED: over.tested ?? '{"summary":"not tested","data":{"tested":false}}',
          GH_FAILS: over.ghFails === true ? '1' : '',
          BUNX_FAILS: over.bunxFails === true ? '1' : '',
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: 'acme/shop',
          GITHUB_SHA: git(at.origin, 'rev-parse', 'HEAD'),
          GITHUB_EVENT_NAME: over.event ?? 'push',
          GITHUB_RUN_ATTEMPT: over.attempt ?? '1',
          DEFAULT_BRANCH: 'main',
          GH_TOKEN: 'job-token',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) expect.unreachable(`the scope step exited ${String(code)}: ${stderr}`);
    const lines = (await Bun.file(output).text()).trim().split('\n');
    return {
      ...Object.fromEntries(lines.map((line) => line.split('=') as [string, string])),
      calls: (await Bun.file(calls).text()).split('\n').filter((line) => line !== ''),
    };
  };

  const APP = { 'apps/web/app/page.tsx': 'export const a = 1;\n', 'README.md': '# shop\n' };

  test('prose alone since the last green push run: the prose scope, against that commit', async () => {
    const at = await repo();
    const green = await at.commit(APP);
    await at.commit({ 'README.md': '# shop, better\n', 'docs/adr/one.md': '# one\n' });
    expect(await decide(at, { green: [green] })).toMatchObject({ scope: 'prose', base: green });
  });

  test('one file that is not prose beside it is the whole gate', async () => {
    const at = await repo();
    const green = await at.commit(APP);
    await at.commit({ 'README.md': '# b\n', 'apps/web/app/page.tsx': 'export const a = 2;\n' });
    expect(await decide(at, { green: [green] })).toMatchObject({ scope: 'full', base: '' });
  });

  // The one that would hide a break: judged against the push before it, a README fix on top of a
  // red commit skips the suites that commit broke and turns the branch green.
  test('prose pushed on top of a red commit is the whole gate: the red commit is in the diff', async () => {
    const at = await repo();
    const green = await at.commit(APP);
    await at.commit({ 'apps/web/app/page.tsx': 'broken(' });
    await at.commit({ 'README.md': '# typo fixed\n' });
    expect(await decide(at, { green: [green] })).toMatchObject({ scope: 'full' });
  });

  test('the base is the NEAREST green ancestor, and a green commit outside the history is none', async () => {
    const at = await repo();
    const first = await at.commit(APP);
    const second = await at.commit({ 'apps/web/app/page.tsx': 'export const a = 2;\n' });
    git(at.origin, 'checkout', '-q', '-b', 'side', first);
    const elsewhere = await at.commit({ 'docs/side.md': '# side\n' });
    git(at.origin, 'checkout', '-q', 'main');
    await at.commit({ 'docs/a.md': '# a\n' });
    const found = await decide(at, { green: [elsewhere, first, second] });
    expect(found).toMatchObject({ scope: 'prose', base: second });
    expect(await decide(at, { green: [elsewhere] })).toMatchObject({ scope: 'full', base: '' });
  });

  test('code moved into docs/ is code: both halves of a rename are read', async () => {
    const at = await repo();
    const green = await at.commit(APP);
    await at.move('apps/web/app/page.tsx', 'docs/page.md');
    expect(await decide(at, { green: [green] })).toMatchObject({ scope: 'full' });
  });

  test('a path git has to quote proves nothing', async () => {
    const at = await repo();
    const green = await at.commit(APP);
    await at.commit({ 'docs/café.md': '# c\n' });
    expect(await decide(at, { green: [green] })).toMatchObject({ scope: 'full' });
  });

  test('every doubt is the whole gate: no green run, a gh that fails, an unchanged tree', async () => {
    const at = await repo();
    await at.commit(APP);
    const head = await at.commit({ 'docs/a.md': '# a\n' });
    expect(await decide(at)).toMatchObject({ scope: 'full', base: '' });
    expect(await decide(at, { green: [head], ghFails: true })).toMatchObject({ scope: 'full' });
    expect(await decide(at, { green: [head] })).toMatchObject({ scope: 'full' });
  });

  test('a repository one commit deep has nothing to unshallow, and still answers', async () => {
    const at = await repo();
    const only = await at.commit(APP);
    expect(await decide(at, { green: [only] })).toMatchObject({ scope: 'full' });
  });

  // `--unshallow` on a whole history is git's exit 128, which failed the prose run of an app whose
  // checkout already asks for all of it.
  test('the prose job reaches the whole history from a shallow checkout and from a full one', async () => {
    const at = await repo();
    await at.commit(APP);
    const head = await at.commit({ 'README.md': '# b\n' });
    const run = job('prose').steps?.find((step) => step.run?.includes('--unshallow'))?.run ?? '';
    for (const depth of [['--depth=1'], []]) {
      made += 1;
      const checkout = join(at.dir, `prose-${String(made)}`);
      git(at.dir, 'clone', '-q', ...depth, `file://${at.origin}`, checkout);
      const child = tree.track(
        Bun.spawn(['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
          cwd: checkout,
          env: { ...Bun.env, ...TEMP_TREE_GIT_ENV, GITHUB_SHA: head },
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      );
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect([depth, code, stderr]).toEqual([depth, 0, '']);
      expect(git(checkout, 'rev-list', '--count', 'HEAD')).toBe('2');
    }
  });

  const TESTED = '{"summary":"PR #7 run 41 tested this tree","data":{"tested":true}}';

  test('a push whose tree a green pull request run gated is tested, and nothing else is asked', async () => {
    const at = await repo();
    await at.commit(APP);
    const found = await decide(at, { tested: TESTED });
    expect(found).toMatchObject({ scope: 'tested', base: '' });
    expect(found.calls).toEqual(['bunx x ci tested --repo acme/shop --json']);
  });

  test('an x ci tested that dies, or answers no JSON, is a doubt', async () => {
    const at = await repo();
    await at.commit(APP);
    expect(await decide(at, { bunxFails: true })).toMatchObject({ scope: 'full' });
    expect(await decide(at, { tested: 'not json' })).toMatchObject({ scope: 'full' });
    expect(await decide(at, { tested: '' })).toMatchObject({ scope: 'full' });
  });

  // `x ci tested` asks about a merge: a pull request has none yet.
  test('a pull request asks for the prose scope alone', async () => {
    const at = await repo();
    const green = await at.commit(APP);
    await at.commit({ 'README.md': '# b\n' });
    const found = await decide(at, { green: [green], event: 'pull_request', tested: TESTED });
    expect(found).toMatchObject({ scope: 'prose', base: green });
    expect(found.calls.filter((call) => call.startsWith('bunx'))).toEqual([]);
  });

  test('a re-run and the weekly run are the whole gate, asked nothing', async () => {
    const at = await repo();
    const green = await at.commit(APP);
    await at.commit({ 'README.md': '# b\n' });
    for (const over of [{ attempt: '2' }, { event: 'schedule' }]) {
      const found = await decide(at, { green: [green], tested: TESTED, ...over });
      expect(found).toMatchObject({ scope: 'full', base: '', calls: [] });
    }
  });

  // A fork's pull request from its own `main` has this branch's name and a workflow the fork wrote:
  // only a push run of this repository is evidence.
  test('the green runs it reads are this workflow’s push runs on the default branch', async () => {
    const at = await repo();
    await at.commit(APP);
    const { calls } = await decide(at);
    const call = calls.find((line) => line.startsWith('gh api')) ?? '';
    expect(call).toContain('repos/acme/shop/actions/workflows/ci.yml/runs');
    for (const filter of ['branch=main', 'event=push', 'status=success']) {
      expect(call).toContain(`-f ${filter}`);
    }
  });
});

describe('unit · what each scope runs', () => {
  test('the scope decides which jobs run, and its default is every part', () => {
    expect(job('plan').outputs?.['scope']).toBe(expr('steps.scope.outputs.scope'));
    expect(job('gate').if).toBe("needs.plan.outputs.scope == 'full'");
    expect(job('prose').if).toBe("needs.plan.outputs.scope == 'prose'");
    expect(job('prose').needs).toBe('plan');
  });

  // GitHub reports a required check whose job was skipped as passed. So `verify` is skipped only
  // where another job proved the tree, and a plan that died — a stale lockfile — runs it, red.
  test('verify is skipped only when the tree was tested, or the prose run was green', () => {
    expect(job('verify').needs).toEqual(['plan', 'gate', 'prose']);
    const skipped = (needs: {
      readonly plan: string;
      readonly scope?: string;
      readonly prose?: string;
      readonly cancelled?: boolean;
    }): boolean => {
      const condition = (job('verify').if ?? '').replace(/^\$\{\{ | \}\}$/g, '');
      const facts: Readonly<Record<string, string>> = {
        'needs.plan.result': needs.plan,
        'needs.plan.outputs.scope': needs.scope ?? '',
        'needs.prose.result': needs.prose ?? 'skipped',
      };
      return !condition.split(' && ').every((clause) => {
        if (clause === '!cancelled()') return needs.cancelled !== true;
        const parts = /^(\S+) != '([a-z]+)'$/.exec(clause);
        const fact = parts?.[1] === undefined ? undefined : facts[parts[1]];
        return fact === undefined
          ? expect.unreachable(`unread clause: ${clause}`)
          : fact !== parts?.[2];
      });
    };
    expect(skipped({ plan: 'success', scope: 'tested' })).toBe(true);
    expect(skipped({ plan: 'success', scope: 'prose', prose: 'success' })).toBe(true);
    expect(skipped({ plan: 'skipped' })).toBe(true);
    expect(skipped({ plan: 'success', scope: 'full' })).toBe(false);
    expect(skipped({ plan: 'success', scope: 'prose', prose: 'failure' })).toBe(false);
    expect(skipped({ plan: 'success', scope: 'prose', prose: 'cancelled' })).toBe(false);
    expect(skipped({ plan: 'failure' })).toBe(false);
    expect(skipped({ plan: 'success', scope: '' })).toBe(false);
  });

  test('a verify with no part to merge is red before it installs anything', () => {
    const first = job('verify').steps?.[0];
    expect(first?.if).toBe("needs.gate.result == 'skipped'");
    expect(first?.run).toContain('exit 1');
    expect(first?.run).not.toContain('{{');
  });

  test('the prose run is x verify --changed against the green commit the plan found', () => {
    const steps = job('prose').steps ?? [];
    expect(steps.at(-1)?.run).toBe('bun run verify --changed --base "$BASE"');
    expect(steps.at(-1)?.env?.['BASE']).toBe(expr('needs.plan.outputs.base'));
    const runs = steps.flatMap((step) => step.run ?? []);
    const fetched = runs.findIndex((run) => run.includes('git -c credential.helper='));
    expect(fetched).toBeGreaterThanOrEqual(0);
    expect(runs.indexOf('bun run setup')).toBeGreaterThan(fetched);
  });

  // The pattern the step trusts, against the table `x verify --changed` reads: a path the step calls
  // prose and the table calls source would run the whole gate on one runner with no services.
  test('every path the step calls prose is one x verify --changed runs no suite of the app for', () => {
    const pattern = /grep -qvE '([^']+)'/.exec(scopeStep().run ?? '')?.[1];
    const prose = new RegExp(pattern ?? '$^');
    const facts = { driftReach: 'everything' as const, known: new Set<string>() };
    for (const path of ['README.md', 'CLAUDE.md', 'docs/adr/0001.md', 'wiki/Home.md']) {
      expect(prose.test(path)).toBe(true);
      expect(classifyChange(path, facts)).toBe('doc');
      const steps = stepsOfChange(path, 'doc');
      for (const heavy of ['e2e', 'live', 'typecheck'] as const) expect(steps).not.toContain(heavy);
    }
    for (const path of [
      'apps/web/content/post.md',
      'packages/db/README.md',
      'docs/diagram.ts',
      'x.verify.json',
      'docsx/a.md',
      '.claude/skills/verify/SKILL.md',
    ]) {
      expect(prose.test(path)).toBe(false);
    }
  });

  // The two reads `x ci tested` and the run list need, on the one job that asks.
  test('the plan job alone reads runs and pull requests, and writes nothing', () => {
    expect(job('plan').permissions).toEqual({
      contents: 'read',
      actions: 'read',
      'pull-requests': 'read',
    });
    expect(job('prose').permissions).toBeUndefined();
    expect(scopeStep().shell).toBe('bash');
    expect(scopeStep().run).not.toContain('{{');
  });
});
