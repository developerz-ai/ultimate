// An unsharded serial suite (live, job, e2e) runs the files discovery kept, never its whole glob:
// the glob reaches a git-ignored scratch copy that discovery already left out. Each file is handed
// to `bun test` anchored (`./pkg/…`): a bare path is a SUBSTRING filter that matches the copy too.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { TEMP_TREE_GIT_ENV, tempTrees } from '@ultimat3/testing';
import type { ExecOptions, ExecResult } from './exec';
import { exec } from './exec';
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

/** A kept live test and a git-ignored copy at a path that ENDS with the kept one's. */
const fixture = async (): Promise<string> => {
  const root = trees.make('x-verify-serial-ignored-');
  await Bun.write(join(root, '.gitignore'), 'tmp/\n');
  await Bun.write(
    join(root, 'pkg/a.live.test.ts'),
    "import { test } from 'bun:test';\ntest('kept-ran', () => {});\n",
  );
  await Bun.write(
    join(root, 'tmp/copy/pkg/a.live.test.ts'),
    "import { expect, test } from 'bun:test';\ntest('ignored-ran', () => expect.unreachable('the git-ignored copy ran'));\n",
  );
  git(root, 'init', '-q');
  return root;
};

describe('unit · an unsharded serial suite runs only the discovered files', () => {
  test('a git-ignored live test is not handed to bun test', async () => {
    const root = await fixture();
    const calls: (readonly string[])[] = [];
    const runner = async (command: readonly string[], _o?: ExecOptions): Promise<ExecResult> => {
      calls.push(command);
      // Counts, as every finished `bun test` prints: exit 0 without them is a run that left early.
      return {
        command,
        ok: true,
        code: 0,
        stdout: ' 1 pass\n 0 fail\n',
        stderr: '',
        durationMs: 1,
      };
    };
    const outcome = await bareTestStep('live').run({ root, runner, workers: 8 });
    expect(outcome.ok).toBe(true);
    expect(calls.length).toBe(1);
    expect(filesIn(calls[0] ?? [])).toEqual(['pkg/a.live.test.ts']);
  });

  test('real bun test executes the kept file and never the ignored copy', async () => {
    const root = await fixture();
    const results: ExecResult[] = [];
    const runner = async (command: readonly string[], options: ExecOptions) => {
      const result = await exec(command, options);
      results.push(result);
      return result;
    };
    const outcome = await bareTestStep('live').run({ root, runner, workers: 8 });
    const output = results.map((one) => `${one.stdout}\n${one.stderr}`).join('\n');
    expect(output).not.toContain('ignored-ran');
    expect(output).toContain('Ran 1 test across 1 file');
    expect(outcome.ok).toBe(true);
  }, 60_000);
});
