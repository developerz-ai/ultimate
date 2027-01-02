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

/** One run of ci that passed on main, as GitHub lists them: the newest first. */
type Passed = readonly [commit: string, event: string];

const GH = `#!/usr/bin/env bash
case "$*" in
  "$REFUSED"*) echo 'HTTP 502' >&2; exit 1 ;;
  'api repos/o/r/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=50 --jq '*) jq -r "$4" <<< "$RUNS" ;;
  "api repos/o/r/actions/workflows/ci.yml/runs?branch=main&head_sha=$SHA&status=success&per_page=50 --jq "*)
    jq -r "$4" <<< "$(jq --arg sha "$SHA" '{workflow_runs: [.workflow_runs[] | select(.head_sha == $sha)]}' <<< "$RUNS")" ;;
  "api repos/o/r/compare/$NEWEST...$SHA --jq .status") echo "$STATUS" ;;
  *) echo "no answer for: $*" >&2; exit 1 ;;
esac
`;

/** Whether the step lets `commit` out while `newest` is the newest that ci passed. */
async function decide(
  file: File,
  commit: string,
  newest: string,
  {
    refused = 'nothing',
    job = 'build',
    step: asked = 'due',
    passed = [[newest, 'push']] as readonly Passed[],
  } = {},
) {
  const dir = await trees.make('deploy-order-');
  await Bun.write(join(dir, 'bin/gh'), GH);
  await chmod(join(dir, 'bin/gh'), 0o755);
  const output = join(dir, 'output');
  await Bun.write(output, '');
  const { steps = [] } = jobOf(await readWorkflow(file), job);
  await Bun.write(
    join(dir, 'step.sh'),
    text(steps.find(({ id, name }) => asked === (id ?? name))?.run),
  );
  const order = Math.sign(MAIN.indexOf(commit) - MAIN.indexOf(newest));
  const { ok } = await run(['bash', '-e', join(dir, 'step.sh')], {
    cwd: dir,
    env: {
      ...{ PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`, GITHUB_OUTPUT: output },
      ...{ GITHUB_REPOSITORY: 'o/r', SHA: commit, NEWEST: newest, REFUSED: refused },
      STATUS: ['behind', 'identical', 'ahead'][order + 1],
      RUNS: JSON.stringify({
        workflow_runs: passed.map(([head_sha, event]) => ({ head_sha, event })),
      }),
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

  // B's push run was red and its dispatched one green, which published it. Asked of the pushes alone,
  // A was still the newest, and the re-run of its deploy put A back over B. A run of ci that is run again
  // keeps its `created_at`, by which GitHub lists them, and so its place: A's stays below B's.
  test('a commit that a dispatched run passed is the newest as well', async () => {
    const passed: readonly Passed[] = [
      [C, 'pull_request'],
      [B, 'schedule'],
      [B, 'workflow_dispatch'],
      [A, 'push'],
    ];
    expect((await decide(file, A, B, { passed })).due).toBe('false');
    expect((await decide(file, B, B, { passed })).due).toBe('true');
  });

  // Who publishes and who is counted are one list: a commit left out of either is put back over.
  test('a push’s run and a dispatched one start it, and no other', async () => {
    const starts = text(jobOf(await readWorkflow(file), 'build').if);
    const events = [...starts.matchAll(/workflow_run\.event == '(\w+)'/g)].map(([, name]) => name);
    expect(events).toEqual(['push', 'workflow_dispatch']);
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

// The app's own check is green minutes before the rest of ci, and stays so when the rest is red.
test('deploy-social-demo.yml: started by hand, it asks that ci passed the commit', async () => {
  const file = 'deploy-social-demo.yml';
  const { steps = [] } = jobOf(await readWorkflow(file), 'build');
  const at = steps.findIndex((step) => step.name === 'ci passed it');
  expect(steps[at]?.if).toBe("github.event_name == 'workflow_dispatch'");
  expect(at).toBeLessThan(steps.findIndex((step) => step.id === 'due'));
  const ask = (passed: readonly Passed[], refused = 'nothing') =>
    decide(file, B, B, { step: 'ci passed it', passed, refused });
  expect((await ask([[B, 'push']])).ok).toBe(true);
  expect((await ask([[B, 'workflow_dispatch']])).ok).toBe(true);
  expect((await ask([[A, 'push']])).ok).toBe(false);
  expect((await ask([[B, 'pull_request']])).ok).toBe(false);
  expect((await ask([[B, 'push']], 'api repos/o/r/actions')).ok).toBe(false);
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
