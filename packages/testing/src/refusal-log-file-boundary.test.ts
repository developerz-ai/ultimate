// `@ultimat3/http` logs a 4xx at `info` once per route and code per minute, `debug` after, in a
// process-wide window, and one worker runs many test files: a file asserting a refusal's `info` line
// went red only when an earlier file on its worker met the same refusal on the same route first. The
// app preload resets the window at every file boundary, as it does the rate-limit store.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove; each run needs its own directory.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`; `node:os` is the only way to ask the platform for it.
import { tmpdir } from 'node:os';
// why: Bun ships no path API; the fixtures import the store by absolute path.
import { join } from 'node:path';

import { ISOLATED_ENV } from './isolated-plugins';

const SRC = import.meta.dir;

const withoutIsolation = (env: NodeJS.ProcessEnv): Record<string, string | undefined> => {
  const { [ISOLATED_ENV]: _isolated, ...rest } = env;
  return rest;
};
const PRELOAD = join(SRC, 'preload.ts');
const REFUSAL_LOG = join(SRC, '..', '..', 'http', 'src', 'refusal-log.ts');

/**
 * Meets a 404 on one route twice — the second file to run is the witness its first line is still
 * `info`, and the repeat in the same file stays `debug`, so the reset is the file boundary's and
 * never a per-test one.
 */
const REFUSES = `import { expect, test } from 'bun:test';
import { refusalLogLevel } from ${JSON.stringify(REFUSAL_LOG)};

const notFound = () =>
  refusalLogLevel({
    status: 404,
    code: 'X_NOT_FOUND',
    error: undefined,
    route: '/posts/:id',
    nowMs: performance.now(),
  });

test('the first 404 on this route in this file is logged at info', () => {
  expect(notFound()).toBe('info');
});

test('a repeat in the same file, within the minute, is logged at debug', () => {
  expect(notFound()).toBe('debug');
});
`;

describe('the app preload, across files in one worker: the refusal log', () => {
  test('a refusal one file logged at info is logged at info again in the next', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'x-refusal-boundary-'));
    try {
      await Bun.write(join(dir, 'a.test.ts'), REFUSES);
      await Bun.write(join(dir, 'b.test.ts'), REFUSES);
      // Awaited, never `Bun.spawnSync`: a child that hangs must stay a worker the timeout can end.
      const run = Bun.spawn({
        cmd: ['bun', 'test', '--preload', PRELOAD, '.'],
        cwd: dir,
        // A shared worker, as `x test` runs an app's files: the isolated mode a parent `x verify`
        // marks its own workers with gives each file a fresh registry and registers no reset.
        env: { ...withoutIsolation(process.env), ULTIMATE_TEST_ALLOW_NET: '0' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
        run.exited,
      ]);
      const output = `${stdout}${stderr}`;
      expect({ exitCode, passed: output.includes('4 pass') }, output).toEqual({
        exitCode: 0,
        passed: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
