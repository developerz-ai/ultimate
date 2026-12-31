// Both deploy workflows' deciding step, RUN: its real script under bash, over a `gh` that answers as
// GitHub does. Whatever order ci's runs end in, an older commit never replaces a newer one, and the
// newest that ci passed is published.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { jobOf, readWorkflow, text } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, run } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

const FILES = ['deploy-docs-site.yml', 'deploy-social-demo.yml'] as const;
type File = (typeof FILES)[number];

/** main, oldest first. */
const MAIN = ['a', 'b', 'c'].map((letter) => letter.repeat(40));
const [A = '', B = '', C = ''] = MAIN;

const GH = `#!/usr/bin/env bash
case "$*" in
  "$REFUSED"*) echo 'HTTP 502' >&2; exit 1 ;;
  'api repos/o/r/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1 --jq .workflow_runs[0].head_sha') echo "$NEWEST" ;;
  "api repos/o/r/compare/$NEWEST...$SHA --jq .status") echo "$STATUS" ;;
  *) echo "no answer for: $*" >&2; exit 1 ;;
esac
`;

/** Whether the step lets `commit` out while `newest` is the newest that ci passed. */
async function decide(
  file: File,
  commit: string,
  newest: string,
  { refused = 'nothing', job = 'build' } = {},
) {
  const dir = await trees.make('deploy-order-');
  await Bun.write(join(dir, 'bin/gh'), GH);
  await chmod(join(dir, 'bin/gh'), 0o755);
  const output = join(dir, 'output');
  await Bun.write(output, '');
  const { steps = [] } = jobOf(await readWorkflow(file), job);
  await Bun.write(join(dir, 'step.sh'), text(steps.find((step) => step.id === 'due')?.run));
  const order = Math.sign(MAIN.indexOf(commit) - MAIN.indexOf(newest));
  const { ok } = await run(['bash', '-e', join(dir, 'step.sh')], {
    cwd: dir,
    env: {
      ...{ PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`, GITHUB_OUTPUT: output },
      ...{ GITHUB_REPOSITORY: 'o/r', SHA: commit, NEWEST: newest, REFUSED: refused },
      STATUS: ['behind', 'identical', 'ahead'][order + 1],
    },
  });
  return { ok, due: (await Bun.file(output).text()).trim().replace('due=', '') };
}

describe.each(FILES)('unit · %s · only the newest commit that ci passed is published', (file) => {
  test.each([
    ['in order', [A, B, C]],
    ['the newest first', [C, A, B]],
    ['the newest in the middle', [B, C, A]],
    ['the newest last', [B, A, C]],
  ])('three green commits whose ci runs end %s: it only moves on', async (_why, ended) => {
    const out: string[] = [];
    for (const [at, commit] of ended.entries()) {
      const newest = [...ended.slice(0, at + 1)].sort().at(-1) ?? '';
      const { due, ok } = await decide(file, commit, newest);
      expect(ok).toBe(true);
      if (due === 'true') out.push(commit);
    }
    expect(out).toEqual([...out].sort());
    expect(out.at(-1)).toBe(C);
  });

  // GitHub's list may be a moment behind the run that just ended.
  test('a commit newer than the newest listed goes out', async () => {
    expect((await decide(file, B, A)).due).toBe('true');
  });

  test.each(['api repos/o/r/actions', 'api repos/o/r/compare'])(
    'GitHub refuses "%s": the run fails, and lets nothing out',
    async (refused) => {
      expect(await decide(file, C, C, { refused })).toEqual({ ok: false, due: '' });
    },
  );

  // A waiting run that another replaces is a commit that never goes out.
  test('one run at a time, whatever started it, and none that waits is dropped', async () => {
    expect((await readWorkflow(file)).concurrency).toEqual({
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

// `gh run rerun --failed` runs `deploy` alone, with the answer `build` gave in the attempt before.
test('deploy-docs-site.yml: a re-run of deploy alone asks again, and publishes nothing older', async () => {
  const file = 'deploy-docs-site.yml';
  const workflow = await readWorkflow(file);
  const [asks, publishes, ...more] = jobOf(workflow, 'deploy').steps ?? [];
  expect(asks).toEqual(jobOf(workflow, 'build').steps?.find((step) => step.id === 'due') ?? {});
  expect(text(publishes?.uses)).toStartWith('actions/deploy-pages@');
  expect(publishes?.if).toBe("steps.due.outputs.due != 'false'");
  expect(more).toEqual([]);
  expect(jobOf(workflow, 'deploy').permissions).toMatchObject({ contents: 'read' });
  expect((await decide(file, A, B, { job: 'deploy' })).due).toBe('false');
});
