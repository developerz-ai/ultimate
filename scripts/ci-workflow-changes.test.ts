// The `changes` question's shape: one action asks `scripts/ci-changes.ts` over a diff that lists both
// halves of a move, the `changes` job and every `packages` shard ask it, and only the jobs no prose
// can reach read the answer — never the gate, its verdict or an app gate. `scaffold-smoke` reads its
// rows from it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { type TempTree, tempTree } from '@ultimat3/testing';
import { actionSteps } from './lib/ci/action-read';
import { expr, type Job, jobOf, readWorkflow, type Step, text } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

const ci = await readWorkflow('ci.yml');
const job = (name: string): Job => jobOf(ci, name);
const changes = job('changes');
const steps = changes.steps ?? [];
const ACTION = './.github/actions/changes';
const asked = await actionSteps('changes');
const runs = asked.map((step) => text(step.run)).join('\n');
const HEAVY = "steps.changes.outputs.heavy != 'false'";

describe('unit · ci.yml · a prose-only diff skips the heavy jobs, never the verdict', () => {
  test('changes waits on nothing, never skips itself, and exposes the classifier`s answer', () => {
    expect(changes.needs).toBeUndefined();
    expect(changes.if).toBeUndefined();
    const outputs: unknown = (changes as Readonly<Record<string, unknown>>)['outputs'];
    expect(outputs).toEqual({
      heavy: expr('steps.classify.outputs.heavy'),
      deploys: expr('steps.classify.outputs.deploys'),
      scaffold: expr('steps.classify.outputs.scaffold'),
    });
    expect(steps.find((step) => step.id === 'classify')?.uses).toBe(ACTION);
    const classify = asked.find((step) => step.id === 'classify');
    expect(text(classify?.run)).toContain('bun --no-install run scripts/ci-changes.ts');
    expect(text(classify?.run)).toContain('--event "$GITHUB_EVENT_NAME"');
    expect(text(classify?.run)).toContain('.data.heavy');
    expect(text(classify?.run)).toContain('.data.scaffold.matrix');
  });

  // The rows are `scripts/lib/ci/scaffold-matrix.ts`'s, sampled on a pull request only: a static
  // list here would be a second copy of them (`scaffold-matrix.test.ts` holds it to NEW_SHAPES).
  // Where a push reuses a run, the rows that run left out come first (`ci-scaffold-rows.test.ts`).
  test('scaffold-smoke`s matrix is the one changes hands it', () => {
    // What follows them is every row, written out: `ci-scaffold-rows.test.ts`.
    const matrix = text(job('scaffold-smoke').strategy?.matrix);
    expect(matrix).toStartWith(
      '${{ fromJSON(needs.tested.outputs.scaffold || needs.changes.outputs.scaffold || ',
    );
  });

  // A rename listed by its new name alone hides the code it moved out of `packages/`.
  test('every diff lists both halves of a move, and a pull request diffs its merge commit', () => {
    const diffs = [...runs.matchAll(/git diff [^\n>]*/g)].map((m) => m[0]);
    expect(diffs.length).toBeGreaterThanOrEqual(2);
    expect(diffs.filter((diff) => !diff.includes('--no-renames'))).toEqual([]);
    expect(runs).toContain('HEAD^1 HEAD');
    for (const target of [changes, job('packages')]) {
      const checkout = (target.steps ?? []).find((step) =>
        text(step.uses).startsWith('actions/checkout@'),
      );
      expect(checkout?.with?.['fetch-depth']).toBe(2);
    }
  });

  // `x verify merge` is red for a step no part reported, and the doc guards read exactly the files
  // `changes` skips for: the gate, its verdict and the app gates never hear the answer. `packages`
  // does (ci.yml, above `changes`): every suite of it that reads a page is a gate `unit` file too.
  test('the verdict and the jobs that read prose never wait on changes', () => {
    for (const name of ['gate', 'verify', 'reference-app-verify', 'deploy-proof']) {
      const target = job(name);
      expect({ [name]: JSON.stringify([target.needs, target.if]).includes('changes') }).toEqual({
        [name]: false,
      });
      expect({ [name]: (target.steps ?? []).some((step) => step.uses === ACTION) }).toEqual({
        [name]: false,
      });
    }
  });

  // Fail-open: only an explicit `false` skips, so a red, cancelled or silent `changes` runs all.
  test('no job reads the answer as anything but "not false"', () => {
    const readers = Object.entries(ci.jobs ?? {})
      .map(([name, target]) => [name, text(target.if)] as const)
      .filter(([, condition]) => condition.includes('needs.changes'));
    expect(readers.length).toBe(6);
    for (const [name, condition] of readers) {
      expect({
        [name]: /needs\.changes\.outputs\.(?:heavy|deploys) != 'false'/.test(condition),
      }).toEqual({
        [name]: true,
      });
      expect({ [name]: /needs\.changes\.outputs\.heavy (==|!=) 'true'/.test(condition) }).toEqual({
        [name]: false,
      });
    }
  });
});

// `packages` waited for `changes`, 11 s of work behind a queue of its own, and queued again after it:
// up to 530 s before a shard could even ask for a runner (run 51805645663). It asks for itself now.
describe('unit · ci.yml · each packages shard asks whether the diff is prose', () => {
  const shard = job('packages').steps ?? [];
  const at = shard.findIndex((step) => step.uses === ACTION);

  test('the one question, after what it needs and before everything that costs', async () => {
    expect(shard.filter((step) => step.uses === ACTION).map((step) => step.id)).toEqual([
      'changes',
    ]);
    const before = shard.slice(0, at).map((step) => step.id ?? text(step.uses).split('@')[0]);
    // Bun alone: a README installed every dependency on eight runners before it was asked about.
    expect(before).toEqual([
      'actions/checkout',
      './.github/actions/tmp-in-memory',
      'bun',
      './.github/actions/bun',
    ]);
    const version = expr('steps.bun.outputs.version');
    expect(shard[at - 1]?.with).toEqual({ 'bun-version': version });
    expect(text(shard[at - 2]?.run)).toContain('< .bun-version');
    // And the install after it does not ask for Bun a second time: these shards end nearly every run.
    const setup = shard.findIndex((step) => step.uses === './.github/actions/setup');
    expect(setup).toBeGreaterThan(at);
    expect(shard[setup]?.with).toEqual({ bun: 'present' });
    const bun = (await actionSteps('setup')).find((step) => step.uses === './.github/actions/bun');
    expect(bun?.if).toBe("inputs.bun != 'present'");
    // The question itself is asked every time, and a red one is a red shard, never a skipped one.
    expect(shard.slice(0, at + 1).map((step) => step.if)).toEqual(
      [...before, 0].map(() => undefined),
    );
  });

  test('every step after it runs unless the answer was "false", and one says so when it was', () => {
    const after = shard.slice(at + 1);
    const says = after.filter((step) => step.if === "steps.changes.outputs.heavy == 'false'");
    expect(says.length).toBe(1);
    expect(text(says[0]?.run)).toContain('$GITHUB_STEP_SUMMARY');
    // What it says is a receipt too, so the upload is every shard's (`ci-workflow-shape-coverage.test.ts`).
    const receipt = after.find((step) => text(step.with?.['name']).startsWith('coverage-part-'));
    const rest = after.filter((step) => step !== says[0] && step !== receipt);
    expect(rest.map((step) => text(step.run)).join('\n')).toContain('coverage-gate.ts --all');
    for (const step of rest) expect(text(step.if), step.name ?? step.uses).toContain(HEAVY);
    // Never an answer read the other way round: empty, from a step that did not finish, runs all.
    for (const step of rest) expect(text(step.if)).not.toMatch(/heavy == |heavy != 'true'/);
  });
});

describe('unit · .github/actions/changes · the paths it finds', () => {
  const list = text(asked.find((step: Step) => text(step.run).includes('git diff'))?.run);
  let tree: TempTree;
  let work: string;
  let before: string;

  /** Two commits, the second one moving code into `docs/`, and an origin that answers nobody. */
  beforeAll(async () => {
    tree = tempTree('ci-changes-');
    work = join(tree.path, 'work');
    const git = async (...args: readonly string[]): Promise<string> => {
      const { code, stdout, stderr } = await tree.git(args, { cwd: work });
      expect([args[0], code, code === 0 ? '' : stderr]).toEqual([args[0], 0, '']);
      return stdout.trim();
    };
    await Bun.write(join(work, 'packages/a.ts'), 'export const a = 1;\n');
    await git('init', '-q', '-b', 'main');
    await git('add', '.');
    await git('commit', '-qm', 'one');
    before = await git('rev-parse', 'HEAD');
    await git('mv', 'packages/a.ts', 'a.md');
    await git('commit', '-qm', 'two');
    await git('remote', 'add', 'origin', join(tree.path, 'nowhere'));
    // `git-again.sh` waits five seconds before it asks a second time.
    await Bun.write(join(tree.path, 'bin/sleep'), '#!/bin/sh\nexit 0\n');
    await chmod(join(tree.path, 'bin/sleep'), 0o755);
  });
  afterAll(() => tree.dispose());

  async function paths(event: string, from: string): Promise<string | undefined> {
    const temp = join(tree.path, Bun.randomUUIDv7());
    await Bun.write(join(temp, 'here'), '');
    const child = tree.spawn(['bash', '-e', '-o', 'pipefail', '-c', list], {
      cwd: work,
      env: {
        PATH: `${join(tree.path, 'bin')}:${Bun.env['PATH'] ?? ''}`,
        RUNNER_TEMP: temp,
        GITHUB_EVENT_NAME: event,
        GITHUB_ACTION_PATH: `${repoRoot()}/.github/actions/changes`,
        BEFORE: from,
      },
    });
    expect(await child.exited).toBe(0);
    const file = Bun.file(join(temp, 'changed.txt'));
    return (await file.exists()) ? await file.text() : undefined;
  }

  /** The second step over a list of paths: what it leaves in `GITHUB_OUTPUT` for the jobs to read. */
  async function answers(...changed: readonly string[]): Promise<Record<string, string>> {
    const temp = join(tree.path, Bun.randomUUIDv7());
    await Bun.write(join(temp, 'changed.txt'), `${changed.join('\n')}\n`);
    const classify = text(asked.find((step) => step.id === 'classify')?.run);
    const child = tree.spawn(['bash', '-e', '-o', 'pipefail', '-c', classify], {
      cwd: repoRoot(),
      env: {
        PATH: Bun.env['PATH'] ?? '',
        RUNNER_TEMP: temp,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_OUTPUT: join(temp, 'output'),
      },
    });
    expect(await child.exited).toBe(0);
    const lines = (await Bun.file(join(temp, 'output')).text()).trim().split('\n');
    return Object.fromEntries(lines.map((line) => line.split(/=(.*)/s).slice(0, 2)));
  }

  test(
    'a page the deploy proof executes answers deploys and not heavy; prose and code answer both alike',
    async () => {
      for (const page of ['wiki/Deploy-To-Render.md', 'wiki/Auth.md']) {
        expect(await answers(page)).toMatchObject({ heavy: 'false', deploys: 'true' });
      }
      expect(await answers('wiki/Home.md')).toMatchObject({ heavy: 'false', deploys: 'false' });
      expect(await answers('packages/a.ts')).toMatchObject({ heavy: 'true', deploys: 'true' });
    },
    REPO_SCAN_TIMEOUT_MS,
  );

  const MOVED = 'a.md\npackages/a.ts\n';

  test('a pull request`s merge commit against its first parent', async () => {
    expect(await paths('pull_request', '')).toBe(MOVED);
  });

  // Every shard asks on a push: one refused fetch among eight would be one shard that ran alone.
  test('a push of one commit asks the remote nothing: its parent is in the checkout', async () => {
    expect(await paths('push', before)).toBe(MOVED);
  });

  test('no commit to compare with is no list, and no list is a full run', async () => {
    expect(await paths('push', '0'.repeat(40))).toBeUndefined();
    expect(await paths('push', '')).toBeUndefined();
    expect(await paths('schedule', '')).toBeUndefined();
    expect(await paths('workflow_dispatch', '')).toBeUndefined();
  });

  test('a push whose old tip cannot be fetched is no list either', async () => {
    expect(await paths('push', 'f'.repeat(40))).toBeUndefined();
  });
});
