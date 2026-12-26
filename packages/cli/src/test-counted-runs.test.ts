// Every `bun test` whose counts `x` reads is told so (`TEST_COUNTED_ENV`): these runs NAME their
// files, and without it a machine with no browser had its e2e step turned from skipped to red
// (#1999). The four ways a suite is started, over one recording runner.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { TEST_COUNTED_ENV, tempTree } from '@ultimat3/testing';
import type { ExecOptions, ExecResult } from './exec';
import { runShards } from './test-shards';
import { runCovered } from './verify-coverage-run';
import type { VerifyContext } from './verify-step';
import { runParallel } from './verify-test-run';
import { resetTestDiscovery, TEST_STEPS } from './verify-tests';

const tree = tempTree('test-counted-runs-');
const E2E = 'apps/web/e2e/a.e2e.test.ts';
const files = [{ path: E2E, bytes: 7 }];

/** The environment each `bun test` was given, or what the run answered instead of starting one. */
const told = async (
  start: (runner: VerifyContext['runner']) => Promise<unknown>,
): Promise<readonly (string | undefined)[]> => {
  const seen: (string | undefined)[] = [];
  await start(async (command: readonly string[], options?: ExecOptions): Promise<ExecResult> => {
    if (command.includes('test')) seen.push(options?.env?.[TEST_COUNTED_ENV]);
    return { command, ok: true, code: 0, stdout: '', stderr: ' 1 pass\n', durationMs: 1 };
  });
  return seen;
};

const step = (name: string) =>
  TEST_STEPS.find((candidate) => candidate.name === name) ?? expect.unreachable(name);

describe('unit · a run whose counts x reads says so', () => {
  beforeAll(async () => {
    await Bun.write(join(tree.path, E2E), '// e2e\n');
    resetTestDiscovery();
  });
  afterAll(async () => {
    resetTestDiscovery();
    await tree.dispose();
  });

  const root = tree.path;
  const env = { PATH: Bun.env['PATH'], ULTIMATE_HEAVY_MEMORY: '0' };

  test.each<[string, (runner: VerifyContext['runner']) => Promise<unknown>]>([
    ['x test', (runner) => runShards({ root, runner, files, workers: 1, env })],
    [
      'a serial gate step cut to its files',
      (runner) => step('e2e').run({ root, runner, workers: 1, env, shard: { index: 1, total: 1 } }),
    ],
    [
      'a parallel gate step',
      (runner) => runParallel({ root, runner, files, workers: 1, type: 'unit', env }),
    ],
    [
      'the covered unit step',
      (runner) => runCovered({ root, runner, files: [E2E], workers: 1, env }),
    ],
  ])('%s', async (_name, start) => {
    expect(await told(start)).toEqual(['1']);
  });
});
