// `.github/workflows/ci-nightly.yml`, RUN: the alarm step's script against a stub `gh` that answers
// two open ci-nightly issues. A red run updates the FIRST one alone: `existing` holds one number,
// never the list (a list in one argument is an issue number `gh` cannot read).

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun ships no path API.
import { type TempTree, tempTree } from '@ultimat3/testing';
import { readWorkflow, text } from './lib/ci-workflow-read';

const script = async (): Promise<string> => {
  const workflow = await readWorkflow('ci-nightly.yml');
  const run = text(workflow.jobs?.['alarm']?.steps?.[0]?.run);
  return run === '' ? expect.unreachable('ci-nightly has one alarm step') : run;
};

/**
 * A `gh` that logs each call as its arguments, each ended by a unit separator and the call by a
 * record separator, so an argument holding a newline or a space stays one argument; it answers
 * the reads the step makes.
 */
const STUB_GH = `#!/usr/bin/env bash
printf '%s\\037' "$@" >> "$GH_LOG"
printf '\\036' >> "$GH_LOG"
case "$1 $2" in
  "issue list") printf '12\\n34\\n' ;;
  "run view") jq -c "\${@: -1}" "$GH_JOBS" ;;
esac
`;

async function runAlarm(
  tree: TempTree,
  conclusion: string,
): Promise<readonly (readonly string[])[]> {
  const bin = join(tree.path, 'bin');
  const log = join(tree.path, 'gh.log');
  const jobs = join(tree.path, 'jobs.json');
  await Bun.write(
    jobs,
    JSON.stringify({
      jobs: [
        { name: 'verify', conclusion: 'success' },
        { name: 'unit', conclusion },
        { name: 'windows', conclusion: 'skipped' },
      ],
    }),
  );
  await Bun.write(join(bin, 'gh'), STUB_GH);
  await tree.spawn(['chmod', '+x', join(bin, 'gh')]).exited;
  const child = tree.spawn(['bash', '-e', '-o', 'pipefail', '-c', await script()], {
    cwd: tree.path,
    env: {
      PATH: `${bin}:${Bun.env['PATH'] ?? ''}`,
      GH_LOG: log,
      GH_JOBS: jobs,
      GH_REPO: 'o/r',
      RUN_ID: '7',
      RUN_URL: 'https://example.test/run/7',
      CONCLUSION: conclusion,
      SHA: 'abc',
    },
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect([code, stderr]).toEqual([0, stderr]);
  const calls = (await Bun.file(log).text()).split('\x1e').filter((call) => call !== '');
  return calls.map((call) => call.split('\x1f').slice(0, -1));
}

describe('unit · ci-nightly updates one issue', () => {
  test('a red run with two open issues edits and comments on the first alone', async () => {
    await using tree = tempTree('ci-nightly-');
    const calls = await runAlarm(tree, 'failure');
    const writes = calls.filter((call) => call[0] === 'issue' && call[1] !== 'list');
    // The whole argument list, flags and their values included: `issue edit 12 34`, `12\n34` as
    // one argument, or an operand after a flag (`--title t 34`) each fail here.
    expect(writes).toEqual([
      ['issue', 'edit', '12', '--title', 'ci scheduled run: 1 job(s) red on main'],
      ['issue', 'comment', '12', '--body', expect.stringContaining('ci.yml scheduled run failure')],
    ]);
  });

  test('a job that hung to its timeout is said: GitHub calls it and its run cancelled', async () => {
    await using tree = tempTree('ci-nightly-');
    const calls = await runAlarm(tree, 'cancelled');
    const comment = calls.find((call) => call[1] === 'comment')?.at(-1);

    expect(comment).toContain('- `unit: cancelled, at its timeout or by hand`');
    expect(comment).not.toContain('verify');
    // The step is reached at all: the job's `if` turned a cancelled run away.
    const alarm = (await readWorkflow('ci-nightly.yml')).jobs?.['alarm'];
    expect(text(alarm?.if)).toContain("workflow_run.event == 'schedule'");
    expect(text(alarm?.if)).not.toContain('conclusion');
  });
});
