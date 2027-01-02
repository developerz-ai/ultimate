// What a red test run says where the kernel ended a process of it for want of memory: in every one of
// the four ways a suite is run. Through 33.6 it read `unit run exited 137`, and its fix was the same run.

import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTrees } from '@ultimat3/testing';
import { fixProblem } from './error-contract';
import type { Runner } from './exec';
import type { Finding } from './output';
import { runShards } from './test-shards';
import { runCovered } from './verify-coverage-run';
import { runParallel } from './verify-test-run';
import { bareTestStep, resetTestDiscovery } from './verify-tests';

const trees = tempTrees();
afterAll(() => trees.dispose());

/** What `exec` answers for a `bun test` whose process was ended, `kills` of them for memory. */
const ending =
  (kills: number | undefined): Runner =>
  async (command) => ({
    command,
    code: 137,
    ok: false,
    stdout: 'bun test v1.5.0\n\na.test.ts:\n',
    stderr: '',
    durationMs: 3,
    ...(kills === undefined ? {} : { memoryKills: kills }),
  });

const A = [{ path: 'a.test.ts', bytes: 1 }];
const findingsOf: Readonly<
  Record<string, (root: string, runner: Runner) => Promise<readonly Finding[]>>
> = {
  'x test': async (root, runner) =>
    (await runShards({ root, runner, env: {}, files: A, workers: 1 })).steps?.[0]?.findings ?? [],
  'a parallel step': async (root, runner) =>
    (await runParallel({ root, runner, env: {}, files: A, workers: 1, type: 'unit' })).findings,
  'a covered step': async (root, runner) =>
    (await runCovered({ root, runner, env: {}, files: ['a.test.ts'], workers: 1 })).findings,
  'a serial step': async (root, runner) => {
    await Bun.write(join(root, 'a.live.test.ts'), '');
    resetTestDiscovery();
    const outcome = await bareTestStep('live').run({ root, runner, env: {} });
    resetTestDiscovery();
    return outcome.findings;
  },
};

describe('unit · a red run the kernel ended for memory', () => {
  test.each(Object.keys(findingsOf))('%s names the memory, and no rerun alone', async (way) => {
    const root = trees.make('test-failure-');
    const run = findingsOf[way];
    const [finding] = (await run?.(root, ending(1))) ?? [];
    expect(finding?.code).toBe('X_TEST_FAILED');
    expect(finding?.cause).toMatch(
      /; the kernel ended 1 process\(es\) for want of memory while it ran, and the limit here is \d+\.\d GB$/,
    );
    expect(finding?.fix).toEndWith('raise the limit of this container or runner first');
    expect(fixProblem(finding?.fix ?? '')).toBeUndefined();

    const [other] = (await run?.(root, ending(undefined))) ?? [];
    expect(other?.cause).not.toContain('memory');
    expect(other?.fix).not.toContain('memory');
  });

  test('a run of several workers is told of one', async () => {
    const files = ['a', 'b', 'c'].map((name) => ({ path: `${name}.test.ts`, bytes: 1 }));
    const root = trees.make('test-failure-');
    const runner = ending(2);
    const { findings } = await runParallel({
      root,
      runner,
      env: {},
      files,
      workers: 3,
      type: 'unit',
    });
    expect(findings[0]?.cause).toContain('the kernel ended 2 process(es)');
    expect(findings[0]?.fix).toEndWith('run one worker at a time: ULTIMATE_TEST_MAX_WORKERS=1');
  });
});
