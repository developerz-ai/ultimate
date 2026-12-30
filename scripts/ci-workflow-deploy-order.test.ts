// Both deploy workflows' deciding steps, RUN: their real scripts under bash with a `gh` and a `git` of
// the test's on PATH. Whatever order ci's runs end in, whoever started them and whatever GitHub still
// lists of the runs before, an older commit is never published over a newer one.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
// why: Bun exposes no path primitives.
import { dirname, join } from 'node:path';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { jobOf, readWorkflow, text } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

const FILES = ['deploy-docs-site.yml', 'deploy-social-demo.yml'] as const;
type File = (typeof FILES)[number];

const [A, B, C] = ['a', 'b', 'c'].map((letter) => letter.repeat(40)) as [string, string, string];

/** The job, or the step, whose green says a run published: what `last-publish.ts` is asked for. */
const PUBLISHED: Readonly<Record<File, string>> = {
  'deploy-docs-site.yml': 'deploy',
  'deploy-social-demo.yml': 'prove the pushed tags resolve',
};

interface World {
  /** main's tip as GitHub names it; undefined is an API that does not answer. */
  readonly main: string | undefined;
  /** The runs before this one, newest first, and whether each published; undefined: not listed. */
  readonly runs?: readonly (readonly [commit: string, published: boolean])[] | undefined;
  /** What changed since the last publish. */
  readonly changed?: readonly string[];
  /** Started by hand: ci itself for the docs site, the workflow for the demo. */
  readonly byHand?: boolean;
}

const GH = `#!/usr/bin/env bash
case "$*" in
  *commits/main*) cat "$DIR/main" ;;
  'run list'*) cat "$DIR/runs.json" ;;
  *actions/runs/*) id="\${2#*actions/runs/}"; cat "$DIR/jobs-\${id%%/*}.json" ;;
  *compare/*) cat "$DIR/compared.json" ;;
  *) echo "no answer for: $*" >&2; exit 1 ;;
esac
`;

/** Whether `file` publishes `commit` in `world`, or that it fails: its `tip` and `due` steps, in order. */
async function decide(file: File, commit: string, world: World) {
  const { main, runs = [], changed = ['packages/core/src/errors.ts'], byHand = false } = world;
  const dir = await trees.make('deploy-order-');
  if (main !== undefined) await Bun.write(join(dir, 'main'), `${main}\n`);
  if (!('runs' in world) || world.runs !== undefined) {
    const listed = runs.map(([sha], id) => ({ id, title: `deploy ${sha}` }));
    await Bun.write(join(dir, 'runs.json'), JSON.stringify(listed));
  }
  for (const [id, [, published]] of runs.entries()) {
    const ran = [{ name: PUBLISHED[file], conclusion: published ? 'success' : 'skipped' }];
    await Bun.write(join(dir, `jobs-${String(id)}.json`), JSON.stringify(ran));
  }
  const compared = { status: 'ahead', files: changed };
  await Bun.write(join(dir, 'compared.json'), JSON.stringify(compared));
  await Bun.write(join(dir, 'bin/gh'), GH);
  await Bun.write(join(dir, 'bin/git'), `#!/usr/bin/env bash\necho ${commit}\n`);
  for (const name of ['gh', 'git']) await chmod(join(dir, 'bin', name), 0o755);

  // Every expression the two steps read; one that is not here is a wire this test does not know.
  const known = new Map([
    ['github.token', 'token'],
    ['github.event_name', byHand ? 'workflow_dispatch' : 'workflow_run'],
    ['github.event.workflow_run.event', byHand ? 'workflow_dispatch' : 'push'],
    ['steps.built.outputs.sha', commit],
  ]);
  const { steps = [] } = jobOf(await readWorkflow(file), 'build');
  let said = '';
  for (const id of ['tip', 'due']) {
    const step = steps.find((one) => one.id === id);
    const env = Object.entries(step?.env ?? {}).map(([name, value]) => {
      const read = known.get(text(value).replace(/^\$\{\{ (.+) \}\}$/, '$1'));
      return [name, read ?? expect.unreachable(`${file}: ${id} reads ${value}`)] as const;
    });
    const output = join(dir, `${id}.out`);
    await Bun.write(output, '');
    await Bun.write(join(dir, `${id}.sh`), text(step?.run));
    const path = [join(dir, 'bin'), dirname(process.execPath), process.env['PATH'] ?? ''];
    const ended = await run(['bash', '-e', join(dir, `${id}.sh`)], {
      cwd: repoRoot(),
      env: {
        ...Object.fromEntries(env),
        ...{ DIR: dir, PATH: path.join(':'), GITHUB_REPOSITORY: 'o/r' },
        ...{ GITHUB_OUTPUT: output, RUNNER_TEMP: dir },
      },
    });
    said += ended.output;
    if (!ended.ok) return { publishes: false, failed: true, said };
    for (const line of (await Bun.file(output).text()).trim().split('\n')) {
      const [name = '', value = ''] = line.split('=');
      known.set(`steps.${id}.outputs.${name}`, value);
    }
  }
  return { publishes: known.get('steps.due.outputs.due') !== 'false', failed: false, said };
}

describe.each(FILES)('unit · %s · an older commit never replaces a newer one', (file) => {
  // main is a, b, c, and c's ci run ends first. The older ones published after it, until 2026-12-30.
  test.each([
    ['every run is listed', false],
    ['GitHub lists none of them', true],
  ])('three merges whose ci runs end out of order, and %s', async (_why, unlisted) => {
    const runs: [string, boolean][] = [];
    for (const commit of [C, A, B]) {
      const world = { main: C, runs: unlisted ? undefined : runs };
      const { publishes, failed } = await decide(file, commit, world);
      expect(failed).toBe(false);
      runs.unshift([commit, publishes]);
    }
    expect(runs).toEqual([
      [B, false],
      [A, false],
      [C, true],
    ]);
  });

  test('started by hand for a commit main moved on from: refused, with the command to run', async () => {
    const { publishes, failed, said } = await decide(file, A, { main: B, byHand: true });
    expect([publishes, failed]).toEqual([false, true]);
    expect(said).toContain(`::error::${A} is not main's tip, ${B} is`);
    expect(said).toMatch(/gh workflow run \S+\.yml --ref main/);
  });

  test('main cannot be read: the run fails, and publishes nothing', async () => {
    const { publishes, failed } = await decide(file, A, { main: undefined });
    expect([publishes, failed]).toEqual([false, true]);
  });

  test('the tip publishes what changed since the last publish, an older commit passed over included', async () => {
    const runs = [
      [B, false],
      [A, true],
    ] as const;
    const at = { main: C, runs };
    expect((await decide(file, C, at)).said).toContain(`last publish: ${A}`);
    expect((await decide(file, C, at)).publishes).toBe(true);
    expect((await decide(file, C, { ...at, changed: ['scripts/a.ts'] })).publishes).toBe(false);
    const byHand = { ...at, changed: ['scripts/a.ts'], byHand: true };
    expect((await decide(file, C, byHand)).publishes).toBe(true);
  });

  // The tip that was read is the newest published only while nothing else publishes, and a waiting run
  // that another replaces is a tip that never went out.
  test('one run at a time, whatever started it, and none that waits is dropped', async () => {
    const { concurrency } = await readWorkflow(file);
    expect(concurrency).toEqual({
      group: file.replace('.yml', ''),
      'cancel-in-progress': false,
      queue: 'max',
    });
  });

  test('all that publishes waits for the decision', async () => {
    const { jobs = {} } = await readWorkflow(file);
    const { steps = [] } = jobs['build'] ?? {};
    const after = steps.slice(steps.findIndex((step) => step.id === 'due') + 1);
    expect(after.length).toBeGreaterThan(0);
    for (const step of after) expect(step.if).toBe("steps.due.outputs.due != 'false'");
    for (const [name, job] of Object.entries(jobs)) {
      if (name === 'build') continue;
      expect(job.needs).toBe('build');
      expect(text(job.if)).toEndWith("needs.build.outputs.due != 'false'");
    }
  });
});
