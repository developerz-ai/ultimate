// An unsharded serial suite (live, job, e2e) runs the files discovery kept, never its whole glob:
// the glob reaches a git-ignored scratch copy that discovery already left out.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { TEMP_TREE_GIT_ENV, tempTrees } from '@ultimat3/testing';
import type { ExecOptions, ExecResult } from './exec';
import { filesIn } from './test-shards';
import { bareTestStep, resetTestDiscovery } from './verify-tests';

const trees = tempTrees();
afterAll(() => trees.dispose());
afterEach(() => resetTestDiscovery());

const git = (cwd: string, ...args: string[]): void => {
  const run = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'ignore',
    stderr: 'ignore',
    env: { ...TEMP_TREE_GIT_ENV, PATH: Bun.env['PATH'] ?? '', HOME: cwd },
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  if (run.exitCode !== 0) expect.unreachable(`git ${args.join(' ')} failed in the fixture`);
};

describe('unit · an unsharded serial suite runs only the discovered files', () => {
  test('a git-ignored live test is not handed to bun test', async () => {
    const root = trees.make('x-verify-serial-ignored-');
    await Bun.write(join(root, '.gitignore'), 'tmp/\n');
    await Bun.write(join(root, 'pkg/a.live.test.ts'), '// live\n');
    await Bun.write(join(root, 'tmp/copy/pkg/a.live.test.ts'), '// scratch\n');
    git(root, 'init', '-q');
    const calls: (readonly string[])[] = [];
    const runner = async (command: readonly string[], _o?: ExecOptions): Promise<ExecResult> => {
      calls.push(command);
      return { command, ok: true, code: 0, stdout: '', stderr: '', durationMs: 1 };
    };
    const outcome = await bareTestStep('live').run({ root, runner, workers: 8 });
    expect(outcome.ok).toBe(true);
    expect(calls.length).toBe(1);
    expect(filesIn(calls[0] ?? [])).toEqual(['pkg/a.live.test.ts']);
  });
});
