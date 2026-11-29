// The suites #1401 named hold their deadlines at the gate's pace: every test or hook deadline they
// declare is `paced(…)`, and none calls `setDefaultTimeout`, which outranks the `--timeout` the gate
// paces for the `job` step. A child run proves the reader itself: a deadline stretches at an
// elevated pace and is the declared number at pace 1.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { TEST_PACE_ENV } from '../packages/core/src/test-pace';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

/** The files the issue cites, and the two job suites that overrode the gate's default. */
const CITED = [
  'packages/cli/src/generate-sign-in.test.ts',
  'packages/cli/src/generate-sign-in.contract.test.ts',
  'packages/cli/src/generate-sign-in-oidc.contract.test.ts',
  'packages/cli/src/generate-sign-in-runtime.contract.test.ts',
  'packages/action/src/client-scale.contract.test.ts',
  'packages/http/src/rate-limit-postgres.live.test.ts',
  'packages/cli/e2e/stream-hole-fixture.ts',
  'packages/jobs/src/queue-wake.job.test.ts',
  'packages/jobs/src/recipes.job.test.ts',
] as const;

/**
 * A call's closing `}, <deadline>)` whose deadline is a number or a `*_MS` name (sums included):
 * what `test`, `beforeEach` and friends take last, hugged or one argument per line. A string there
 * (`}, 'rollback')`) is no deadline.
 */
const DEADLINE =
  /\}\s*,\s*((?:[\d_]+|[A-Z][A-Z0-9_]*_MS)(?:\s*[+*]\s*(?:[\d_]+|[A-Z][A-Z0-9_]*_MS))*)\s*,?\s*\)/g;

/** The `*_MS` names this source declares at the gate's pace: `const NAME = paced(…)`. */
const pacedNames = (source: string): ReadonlySet<string> =>
  new Set(
    [...source.matchAll(/\bconst ([A-Z][A-Z0-9_]*_MS) = paced\(/g)].map((hit) => hit[1] ?? ''),
  );

/** Every unpaced deadline in a source, as `line: expression`. A paced constant alone is paced. */
export function rawDeadlines(source: string): readonly string[] {
  const paced = pacedNames(source);
  return [...source.matchAll(DEADLINE)]
    .filter((hit) => !paced.has(hit[1] ?? ''))
    .map((hit) => `${String(source.slice(0, hit.index).split('\n').length)}: ${hit[1] ?? ''}`);
}

describe('the rule, on fixtures', () => {
  test('a number or a constant as the last argument is raw; paced(…) and a string are not', () => {
    expect(rawDeadlines("test('a', async () => {\n}, 60_000);")).toEqual(['2: 60_000']);
    expect(rawDeadlines('beforeAll(() => {}, E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS);')).toEqual([
      '1: E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS',
    ]);
    expect(rawDeadlines("test('a', async () => {}, paced(60_000));")).toEqual([]);
    expect(rawDeadlines("await tx(async () => {}, 'rollback');")).toEqual([]);
  });

  test('a *_MS constant is paced only when this file declares it = paced(…)', () => {
    const call = "test(\n  'a',\n  async () => {\n  },\n  RUN_MS,\n);";
    expect(rawDeadlines(`const RUN_MS = paced(60_000);\n${call}`)).toEqual([]);
    expect(rawDeadlines(`const RUN_MS = 60_000;\n${call}`)).toEqual(['5: RUN_MS']);
    expect(rawDeadlines(call)).toEqual(['4: RUN_MS']);
  });
});

describe('the cited suites', () => {
  for (const path of CITED) {
    test(
      `${path} declares every deadline at the gate's pace`,
      async () => {
        const source = await Bun.file(join(repoRoot(), path)).text();
        expect(rawDeadlines(source)).toEqual([]);
        expect(source).not.toContain('setDefaultTimeout(');
        expect(source).toContain('paced(');
      },
      REPO_SCAN_TIMEOUT_MS,
    );
  }
});

describe('paced(), in a real bun test run', () => {
  /** One 150 ms body under `paced(100)`: over its deadline at pace 1, inside it at pace 3. */
  const FIXTURE = `
import { test } from 'bun:test';
import { paced } from ${JSON.stringify(join(repoRoot(), 'packages/core/src/test-pace.ts'))};
test('slow', () => Bun.sleep(150), paced(100));
`;

  const runAt = async (pace: string | undefined): Promise<number> => {
    const dir = await mkdtemp(join(tmpdir(), 'x-paced-'));
    try {
      await Bun.write(join(dir, 'slow.test.ts'), FIXTURE);
      const env: Record<string, string | undefined> = { ...Bun.env, [TEST_PACE_ENV]: pace };
      if (pace === undefined) delete env[TEST_PACE_ENV];
      const child = Bun.spawn({
        cmd: [process.execPath, 'test', './slow.test.ts'],
        cwd: dir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      });
      return await child.exited;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  test('at pace 1 the declared deadline holds, and an elevated pace stretches it', async () => {
    expect(await runAt(undefined)).not.toBe(0);
    expect(await runAt('1')).not.toBe(0);
    expect(await runAt('3')).toBe(0);
  }, 60_000);
});
