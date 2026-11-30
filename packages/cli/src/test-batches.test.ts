// Spending a pass as a few `bun test` processes in sequence: the split is a pure function of the
// file list and the width, every batch fits the per-worker cap, and the results add up.

import { describe, expect, test } from 'bun:test';
import type { ExecResult, Runner } from './exec';
import { runBatches, testBatches } from './test-batches';
import { BATCH_FILES_PER_WORKER } from './test-workers';

const filesOf = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `t/${String(index).padStart(4, '0')}.test.ts`);

describe('unit · test batches', () => {
  test('a selection that fits one batch is ONE batch, the list itself, sorted', () => {
    const files = filesOf(BATCH_FILES_PER_WORKER * 4).reverse();
    const batches = testBatches(files, 4);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([...files].sort());
  });

  test('a corpus larger than the cap is split into the fewest batches that fit', () => {
    const cap = BATCH_FILES_PER_WORKER * 12;
    const batches = testBatches(filesOf(768), 12);
    expect(batches).toHaveLength(Math.ceil(768 / cap));
    for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(cap);
    // Sizes differ by at most one, and every file lands exactly once.
    const sizes = batches.map((batch) => batch.length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    expect(batches.flat().sort()).toEqual(filesOf(768));
  });

  test('the peak is a function of the width, not the corpus: batch size never grows with it', () => {
    for (const corpus of [300, 3000, 30000]) {
      const largest = Math.max(...testBatches(filesOf(corpus), 8).map((batch) => batch.length));
      expect(largest).toBeLessThanOrEqual(8 * BATCH_FILES_PER_WORKER);
    }
  });

  test('the split is deterministic: discovery order cannot change which batch a file is in', () => {
    const files = filesOf(1000);
    const shuffled = [...files].sort(() => 0.5 - Math.random());
    expect(testBatches(shuffled, 6)).toEqual(testBatches(files, 6));
  });

  test('round-robin: every batch gets a slice of every stretch of the sorted list', () => {
    const batches = testBatches(filesOf(100), 1);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches[0]?.slice(0, 2)).toEqual([
      't/0000.test.ts',
      `t/${String(batches.length).padStart(4, '0')}.test.ts`,
    ]);
  });

  test('an empty selection is one empty batch, never zero', () => {
    expect(testBatches([], 4)).toEqual([[]]);
  });
});

const result = (command: readonly string[], code: number, stdout: string): ExecResult => ({
  command,
  code,
  ok: code === 0,
  stdout,
  stderr: '',
  durationMs: 10,
});

describe('unit · running batches', () => {
  test('batches run one after another, and a red one does not stop the rest', async () => {
    let running = 0;
    const seen: string[][] = [];
    const runner: Runner = async (command) => {
      running += 1;
      expect(running).toBe(1);
      // One macrotask turn while "running": a second batch launched beside this one lands here.
      await new Promise<void>((resolve) => setImmediate(resolve));
      running -= 1;
      seen.push(command.slice(2));
      return result(command, seen.length === 1 ? 1 : 0, `batch ${seen.length}`);
    };
    const run = await runBatches({
      runner,
      batches: [['a'], ['b'], ['c']],
      argsFor: (files) => ['bun', 'test', ...files],
      options: { cwd: '/' },
    });
    expect(seen).toEqual([['a'], ['b'], ['c']]);
    expect(run.ok).toBe(false);
    expect(run.code).toBe(1);
    expect(run.results).toHaveLength(3);
    expect(run.durationMs).toBe(30);
    // Every batch's output is kept, each under the line that names it.
    expect(run.output).toContain('batch 1 of 3 · 1 file(s)');
    expect(run.output).toContain('batch 3');
  });

  test('one batch reads byte for byte as the unbatched run always did', async () => {
    const run = await runBatches({
      runner: async (command) => result(command, 0, ' 3 pass\n 0 fail\nRan 3 tests across 1 file.'),
      batches: [['a']],
      argsFor: (files) => ['bun', 'test', ...files],
      options: { cwd: '/' },
    });
    expect(run.output).toBe(' 3 pass\n 0 fail\nRan 3 tests across 1 file.');
    expect(run.ok).toBe(true);
    expect(run.code).toBe(0);
  });
});

describe('unit · a batch measured and re-planned by its lease', () => {
  test("the lease's width runs, its sampler hears the pid, and the caller's onSpawn still does", async () => {
    const spawnedTo: string[] = [];
    const widths: string[] = [];
    const runner: Runner = async (command, options) => {
      options.onSpawn?.(4242);
      widths.push(command.join(' '));
      return result(command, 0, '');
    };
    let released = 0;
    const run = await runBatches({
      runner,
      batches: [filesOf(6)],
      workers: 6,
      lease: async (want) => ({
        // A lease that re-planned against live memory hands back fewer than were asked for.
        count: Math.min(want, 2),
        watch: (pid) => spawnedTo.push(`watch ${String(pid)}`),
        release: () => {
          released += 1;
        },
      }),
      argsFor: (_files, width) => [`--parallel=${String(width)}`],
      options: { cwd: '/', onSpawn: (pid) => spawnedTo.push(`caller ${String(pid)}`) },
    });
    expect(run.widths).toEqual([2]);
    expect(widths).toEqual(['--parallel=2']);
    expect(spawnedTo).toEqual(['caller 4242', 'watch 4242']);
    expect(released).toBe(1);
  });
});

describe('unit · a batch the lease narrowed', () => {
  // Four workers' worth of files handed to the one worker live memory allowed would run past the
  // recycle point the batch size exists to hold.
  test('is re-cut to the files per worker at the width it got, under the one lease', async () => {
    const ranFiles: string[][] = [];
    const watched: number[] = [];
    let leases = 0;
    let released = 0;
    let pid = 100;
    const run = await runBatches({
      runner: async (command, options) => {
        pid += 1;
        options.onSpawn?.(pid);
        ranFiles.push(command.slice(1));
        return result(command, 0, ' 2 pass\n 0 fail\nRan 2 tests across 2 files.');
      },
      batches: [filesOf(8)],
      workers: 4,
      filesPerWorker: 2,
      lease: async () => {
        leases += 1;
        return {
          count: 1,
          watch: (spawned) => watched.push(spawned),
          release: () => {
            released += 1;
          },
        };
      },
      argsFor: (files, width) => [`--parallel=${String(width)}`, ...files],
      options: { cwd: '/' },
    });
    // Four processes of two files each, every original file exactly once, each one sampled.
    expect(ranFiles.map((files) => files.length)).toEqual([2, 2, 2, 2]);
    expect(ranFiles.flat().sort()).toEqual(filesOf(8));
    expect(watched).toEqual([101, 102, 103, 104]);
    expect(run.widths).toEqual([1, 1, 1, 1]);
    expect(run.processes).toBe(4);
    expect([leases, released]).toEqual([1, 1]);
    // Each process's output is labelled with the files it really ran, not the planned batch.
    expect(run.output.match(/2 file\(s\)|2 files/g)?.length ?? 0).toBeGreaterThan(0);
    expect(run.output).not.toContain('8 file');
  });

  test('a batch that got its full width runs whole', async () => {
    const commands: string[] = [];
    await runBatches({
      runner: async (command) => {
        commands.push(command.join(' '));
        return result(command, 0, '');
      },
      batches: [filesOf(8)],
      workers: 4,
      filesPerWorker: 2,
      lease: async (want) => ({ count: want, release: () => undefined }),
      argsFor: (files, width) => [`--parallel=${String(width)}`, String(files.length)],
      options: { cwd: '/' },
    });
    expect(commands).toEqual(['--parallel=4 8']);
  });
});
