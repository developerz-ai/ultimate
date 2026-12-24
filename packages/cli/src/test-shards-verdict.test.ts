// `x test`'s verdict over what bun reported, not only its exit code: a run whose every test skipped
// itself is not a pass, and a failure's fix narrows to a file that failed instead of rerunning all.

import { describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp or recursive removal; the run reads the files from a real root.
import { mkdtempSync, rmSync } from 'node:fs';
// why: the scratch root lives under the OS temp directory, which only node:os names.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { TEST_SERVICES_START } from '@ultimat3/testing';
import type { Runner } from './exec';
import type { TestFile } from './test-select';
import { runShards } from './test-shards';

const answering =
  (stdout: string, code = 0): Runner =>
  async (command) => ({ command, code, ok: code === 0, stdout, stderr: '', durationMs: 3 });

const files = (...paths: readonly string[]): readonly TestFile[] =>
  paths.map((path) => ({ path, bytes: 100 }));

const findingsOf = (result: Awaited<ReturnType<typeof runShards>>) =>
  result.steps?.flatMap((step) => [...step.findings]) ?? [];

describe('unit · x test over a run that ran nothing', () => {
  test('every test skipped: not ok, exit 1, and the cause names the unset service', async () => {
    const result = await runShards({
      root: '/app',
      runner: answering(' 0 pass\n 2 skip\n 0 fail\nRan 2 tests across 1 file.\n'),
      files: files('apps/web/orders.live.test.ts'),
      workers: 1,
      type: 'live',
      env: {},
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.summary).not.toContain('passed');
    const [finding] = findingsOf(result);
    expect(finding?.code).toBe('X_TEST_FAILED');
    expect(finding?.cause).toContain('TEST_DATABASE_URL');
    expect(finding?.fix).toContain('&& x test live --workers 1   # ');
  });

  // The files say what they need: an SMTP-only suite is never told to start Postgres, Redis and NATS.
  test('the services the skipped files declare are the ones named', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shards-needs-'));
    try {
      await Bun.write(
        join(root, 'apps/web/mail.live.test.ts'),
        "liveTest('sends', fn, { needs: ['smtp'] });\n",
      );
      const result = await runShards({
        root,
        runner: answering(' 0 pass\n 2 skip\n 0 fail\nRan 2 tests across 1 file.\n'),
        files: files('apps/web/mail.live.test.ts'),
        workers: 1,
        type: 'live',
        env: {},
      });
      const [finding] = findingsOf(result);
      expect(finding?.cause).toContain('TEST_SMTP_URL');
      expect(finding?.cause).not.toContain('TEST_DATABASE_URL');
      expect(finding?.fix).not.toContain(TEST_SERVICES_START);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a run that executed a test stays a pass, skips beside it or not', async () => {
    const result = await runShards({
      root: '/app',
      runner: answering(' 1 pass\n 2 skip\n 0 fail\n'),
      files: files('apps/web/orders.live.test.ts'),
      workers: 1,
      type: 'live',
      env: {},
    });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
  });
});

describe('unit · X_TEST_FAILED names the file that failed', () => {
  test('the cause lists the failing files and the fix reruns the first one alone', async () => {
    const output = [
      'apps/web/b.test.ts:',
      '(fail) b breaks [1ms]',
      'apps/web/c.test.ts:',
      '(fail) c breaks [1ms]',
      ' 1 pass',
      ' 2 fail',
    ].join('\n');
    const result = await runShards({
      root: '/app',
      runner: answering(output, 1),
      files: files('apps/web/a.test.ts', 'apps/web/b.test.ts', 'apps/web/c.test.ts'),
      workers: 3,
      type: 'unit',
      filter: 'apps/web/',
      env: {},
    });
    const [finding] = findingsOf(result);
    expect(finding?.code).toBe('X_TEST_FAILED');
    expect(finding?.cause).toContain('apps/web/b.test.ts, apps/web/c.test.ts');
    expect(finding?.fix).toBe('x test unit --filter apps/web/b.test.ts --workers 1');
    // Printed whole: nothing in it is overlong. A source-mapped frame's caret, 60 KB of spaces, is
    // dropped from a red run (`verify-test-output.ts`), the gate's cut and this one's alike.
    expect(result.steps?.[0]?.output).toBe(output);
    const mapped = await runShards({
      root: '/app',
      runner: answering([`${' '.repeat(60_119)}^`, output].join('\n'), 1),
      files: files('apps/web/b.test.ts'),
      workers: 1,
      type: 'unit',
      env: {},
    });
    expect(mapped.steps?.[0]?.output).toBe(output);
    // The whole-selection rerun is still reported, where a caller reads it: `data.reproduce`.
    expect((result.data as { reproduce: string }).reproduce).toBe(
      'x test unit --filter apps/web/ --workers 3',
    );
  });
});
