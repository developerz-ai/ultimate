// One test type as one gate step. The two things a reader of a red gate acts on are asserted here:
// the reproduction (a command that reruns the same selection, never a different one) and the fact
// that a green run contributes no output while a red one carries the assertion diff.
//
// The per-shard cases this file used to hold are gone with the packer: `bun test --parallel=N`
// hands each free worker the next file, so there is no shard index for a gate step to name and no
// partition of ours for a test to assert. `test-shards.ts`'s header carries what that measured.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { expectDocsLink } from './docs-link-fixture';
import type { ExecResult, Runner } from './exec';
import type { TestFile } from './test-select';
import { filesIn, TEST_TIMINGS_FILE } from './test-shards';
import { SHARED_BATCH_FILES_PER_WORKER as BATCH_FILES_PER_WORKER } from './test-workers';
import { runParallel } from './verify-test-run';

const files = (count: number): readonly TestFile[] =>
  Array.from({ length: count }, (_, index) => ({
    path: `f${index}.test.ts`,
    bytes: (count - index) * 100,
  }));

/** Bun's own, over every file it was handed: fewer is a file it never loaded. */
const summary = (pass: number, fail: number, loaded: number): string =>
  `\n ${pass} pass\n ${fail} fail\n 1 expect() calls\nRan ${pass + fail} tests across ${loaded} files. [9.00ms]`;

function testRunner(fails: boolean): {
  runner: Runner;
  seen: { command: readonly string[]; env: Record<string, string | undefined> | undefined }[];
} {
  const seen: {
    command: readonly string[];
    env: Record<string, string | undefined> | undefined;
  }[] = [];
  const runner: Runner = async (command, options) => {
    seen.push({ command, env: options.env });
    const loaded = filesIn(command).length;
    const result: ExecResult = {
      command,
      code: fails ? 1 : 0,
      ok: !fails,
      stdout: fails ? `assertion diff${summary(0, 1, loaded)}` : summary(2, 0, loaded),
      stderr: '',
      durationMs: 11,
    };
    return result;
  };
  return { runner, seen };
}

describe('runParallel', () => {
  test("the step names its slowest files from the cache Bun's --update-timings rewrote", async () => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-run-parallel-'));
    try {
      const { runner } = testRunner(false);
      // What `bun test --update-timings` leaves behind, a file outside this selection included.
      await Bun.write(
        join(root, TEST_TIMINGS_FILE),
        JSON.stringify({
          version: 1,
          files: { 'f1.test.ts': 4_000, 'f0.test.ts': 20, 'x.test.ts': 9_999 },
        }),
      );
      const outcome = await runParallel({
        root,
        runner,
        files: files(3),
        workers: 2,
        type: 'unit',
      });
      expect(outcome.slowest).toEqual([
        { file: 'f1.test.ts', ms: 4_000 },
        { file: 'f0.test.ts', ms: 20 },
      ]);
      // No cache: nothing to name, and no key at all.
      await rm(join(root, TEST_TIMINGS_FILE));
      const untimed = await runParallel({
        root,
        runner,
        files: files(3),
        workers: 2,
        type: 'unit',
      });
      expect('slowest' in untimed).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // The gate printed `unit run exited 1 across 4 worker(s) (1188 file(s))` and a fix that ran all of
  // them again; `x test` named the file over the same output.
  test('a red run names the failing file, reruns it alone, and drops the stray caret', async () => {
    const stdout = [
      'f1.test.ts:',
      `${' '.repeat(60_119)}^`,
      'error: expect(received).toBe(expected)',
      '(fail) adds up [1.00ms]',
      'f2.test.ts:',
      '(pass) is fine [1.00ms]',
      summary(1, 1, 2),
    ].join('\n');
    const outcome = await runParallel({
      root: '/app',
      runner: async (command) => ({
        command,
        code: 1,
        ok: false,
        stdout,
        stderr: '',
        durationMs: 1,
      }),
      files: files(3),
      workers: 2,
      type: 'unit',
    });
    const [finding] = outcome.findings;
    expect(finding?.cause).toEndWith('; failing: f1.test.ts');
    expect(finding?.fix).toContain('f1.test.ts');
    expect(finding?.fix).not.toContain('f2.test.ts');
    expect(outcome.output).toContain('error: expect(received).toBe(expected)');
    expect(outcome.output?.length).toBeLessThan(stdout.length - 60_000);
    // Counted from what Bun printed, never from the cut text.
    expect(outcome.tests).toEqual({ ran: 2, skipped: 0 });
  });

  test('one run carries every selected file, at the asked width', async () => {
    const { runner, seen } = testRunner(false);
    const outcome = await runParallel({
      root: '/app',
      runner,
      files: files(12),
      workers: 4,
      type: 'unit',
    });

    expect(seen.length).toBe(1);
    expect(seen[0]?.command).toContain('--parallel=4');
    expect(filesIn(seen[0]?.command ?? [])).toEqual([...files(12).map((f) => f.path)].sort());
    expect(outcome.ok).toBe(true);
    expect(outcome.workers).toBe(4);
  });

  // The database is per WORKER and Bun owns the workers now: it numbers each real process with
  // `BUN_TEST_WORKER_ID`, which `@ultimat3/testing`'s `workerId` reads. Exporting
  // `ULTIMATE_TEST_WORKER` here — that function's FIRST key — would pin all N of them to one
  // database, which is the numbered-test-database design silently switched off.
  test('nothing pins every worker to one database', async () => {
    const { runner, seen } = testRunner(false);
    await runParallel({ root: '/app', runner, files: files(6), workers: 3, type: 'unit' });
    expect(seen[0]?.env?.['ULTIMATE_TEST_WORKER']).toBeUndefined();
  });

  test('a failure names the type, the exit code, the width and the file count', async () => {
    const { runner } = testRunner(true);
    const outcome = await runParallel({
      root: '/app',
      runner,
      files: files(9),
      workers: 3,
      type: 'contract',
    });

    expect(outcome.ok).toBe(false);
    const finding = outcome.findings[0];
    expect(finding?.code).toBe('X_TEST_FAILED');
    expect(finding?.cause).toContain('contract run exited 1 across 3 worker(s) (9 file(s))');
    expect(finding?.fix).toBe('x test contract --workers 3');
    expectDocsLink(finding);
  });

  test('a green run contributes no output, and a red one carries the diff', async () => {
    const green = await runParallel({
      root: '/app',
      runner: testRunner(false).runner,
      files: files(4),
      workers: 2,
      type: 'unit',
    });
    expect(green.output).toBeUndefined();

    const red = await runParallel({
      root: '/app',
      runner: testRunner(true).runner,
      files: files(4),
      workers: 2,
      type: 'unit',
    });
    expect(red.output).toContain('assertion diff');
  });

  // The counts are how the suite ratchet tells a step that ran from one that skipped itself to
  // nothing (`X_VERIFY_SUITE_VANISHED`), so they have to survive the change of runner shape.
  test('the run summary is read back, so the suite ratchet still has counts', async () => {
    const outcome = await runParallel({
      root: '/app',
      runner: testRunner(false).runner,
      files: files(4),
      workers: 2,
      type: 'unit',
    });
    expect(outcome.tests?.ran).toBe(2);
  });

  test('the reported width is the CLAMPED one, so the reproduction is runnable', async () => {
    const { runner, seen } = testRunner(true);
    const outcome = await runParallel({
      root: '/app',
      runner,
      files: files(2),
      workers: 8,
      type: 'unit',
    });
    expect(outcome.workers).toBe(2);
    expect(seen[0]?.command).toContain('--parallel=2');
    expect(outcome.findings[0]?.fix).toBe('x test unit --workers 2');
  });

  // A corpus past the cap is several `bun test` processes in sequence, so the peak is bounded by
  // the width — and the ratchet's counts and the red output have to survive the split.
  test('a large selection runs in batches, and the counts are summed across them', async () => {
    const { runner, seen } = testRunner(false);
    const selection = files(BATCH_FILES_PER_WORKER * 2 * 3);
    const outcome = await runParallel({
      root: '/app',
      runner,
      files: selection,
      workers: 2,
      type: 'unit',
    });
    expect(seen.length).toBe(3);
    for (const call of seen) expect(call.command).toContain('--parallel=2');
    expect(seen.flatMap((call) => filesIn(call.command)).sort()).toEqual(
      selection.map((file) => file.path).sort(),
    );
    expect(outcome.tests?.ran).toBe(6);
    expect(outcome.workers).toBe(2);
  });

  test('a red batch fails the step with every batch in the output, and the rerun is the width', async () => {
    const { runner } = testRunner(true);
    const outcome = await runParallel({
      root: '/app',
      runner,
      files: files(BATCH_FILES_PER_WORKER * 2 + 1),
      workers: 2,
      type: 'unit',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.findings).toHaveLength(1);
    expect(outcome.findings[0]?.fix).toBe('x test unit --workers 2');
    expect(outcome.output).toContain('batch 2 of 2');
    expect(outcome.tests?.ran).toBe(2);
  });
});

describe('the width a narrowed step reports', () => {
  test('the peak the machine allowed, beside the plan, with one count of each', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-width-'));
    try {
      const { runner } = testRunner(false);
      const outcome = await runParallel({
        root,
        runner,
        files: files(4),
        workers: 4,
        type: 'unit',
        widthReason: '4 workers (budget 7.8 GB)',
        lease: async () => ({ count: 2, release: () => undefined }),
      });
      expect(outcome.workers).toBe(2);
      expect(outcome.widthReason).toContain('ran 2 at once (peak), planned 4');
      expect(outcome.widthReason).not.toContain('2 of 4');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
