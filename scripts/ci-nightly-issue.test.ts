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
 * A `gh` that logs each call on one line, each argument shell-quoted (`%q`, so a newline inside one
 * stays inside it), and answers the reads the step makes.
 */
const STUB_GH = `#!/usr/bin/env bash
printf '%q ' "$@" >> "$GH_LOG"
printf '\\n' >> "$GH_LOG"
case "$1 $2" in
  "issue list") printf '12\\n34\\n' ;;
  "run view") printf '["unit"]\\n' ;;
esac
`;

async function runAlarm(tree: TempTree, conclusion: string): Promise<readonly string[]> {
  const bin = join(tree.path, 'bin');
  const log = join(tree.path, 'gh.log');
  await Bun.write(join(bin, 'gh'), STUB_GH);
  await tree.spawn(['chmod', '+x', join(bin, 'gh')]).exited;
  const child = tree.spawn(['bash', '-e', '-o', 'pipefail', '-c', await script()], {
    cwd: tree.path,
    env: {
      PATH: `${bin}:${Bun.env['PATH'] ?? ''}`,
      GH_LOG: log,
      GH_REPO: 'o/r',
      RUN_ID: '7',
      RUN_URL: 'https://example.test/run/7',
      CONCLUSION: conclusion,
      SHA: 'abc',
    },
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect([code, stderr]).toEqual([0, stderr]);
  return (await Bun.file(log).text()).trim().split('\n');
}

describe('unit · ci-nightly updates one issue', () => {
  test('a red run with two open issues edits and comments on the first alone', async () => {
    await using tree = tempTree('ci-nightly-');
    const calls = await runAlarm(tree, 'failure');
    const writes = calls.filter((call) => /^issue (?:edit|comment|create)/.test(call));
    expect(writes.map((call) => call.split(' ').slice(0, 3).join(' '))).toEqual([
      'issue edit 12',
      'issue comment 12',
    ]);
  });
});
