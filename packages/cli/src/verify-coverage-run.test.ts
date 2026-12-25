import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive; the fixture app is a real tree `bun test` runs in.
import { existsSync } from 'node:fs';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { measureCoverage } from './coverage-floor';
import type { CoverageMap } from './coverage-lcov';
import { mergeCoverage } from './coverage-lcov';
import type { Runner } from './exec';
import { exec } from './exec';
import {
  COVERAGE_DIR,
  COVERAGE_SLICE_FILES,
  coverageSlices,
  coveredArgs,
  runCovered,
} from './verify-coverage-run';
import { shardFiles } from './verify-shard';

describe('coverageSlices', () => {
  test('a directory stays in one slice, and slices fill in sorted order up to the cap', () => {
    const files = [
      'apps/web/app/posts/b.test.ts',
      'apps/web/app/feed/a.test.ts',
      'apps/web/app/posts/a.test.ts',
      'apps/web/app/feed/b.test.ts',
      'packages/db/src/x.test.ts',
    ];
    expect(coverageSlices(files, 4)).toEqual([
      ['apps/web/app/feed/a.test.ts', 'apps/web/app/feed/b.test.ts'].concat([
        'apps/web/app/posts/a.test.ts',
        'apps/web/app/posts/b.test.ts',
      ]),
      ['packages/db/src/x.test.ts'],
    ]);
    // Three would split `posts` from `feed` rather than cut either directory in two.
    expect(coverageSlices(files, 3)).toEqual([
      ['apps/web/app/feed/a.test.ts', 'apps/web/app/feed/b.test.ts'],
      ['apps/web/app/posts/a.test.ts', 'apps/web/app/posts/b.test.ts', 'packages/db/src/x.test.ts'],
    ]);
  });

  test('only a directory larger than the cap is cut', () => {
    const big = Array.from({ length: 5 }, (_, i) => `apps/web/app/big/t${String(i)}.test.ts`);
    expect(coverageSlices(['a/first.test.ts', ...big, 'z/last.test.ts'], 2)).toEqual([
      ['a/first.test.ts'],
      big.slice(0, 2),
      big.slice(2, 4),
      big.slice(4),
      ['z/last.test.ts'],
    ]);
  });

  test('a pure function of the file SET: order and duplicates change nothing', () => {
    const files = ['b/2.test.ts', 'a/1.test.ts', 'b/1.test.ts'];
    expect(coverageSlices([...files].reverse())).toEqual(coverageSlices([...files, 'a/1.test.ts']));
    expect(coverageSlices([])).toEqual([]);
    expect(COVERAGE_SLICE_FILES).toBeGreaterThan(1);
  });
});

// Each file anchored: a bare `a.test.ts` is a substring filter that also runs `tmp/copy/a.test.ts`.
test('coveredArgs: lcov into the slice’s own directory, the explicit files last', () => {
  expect(coveredArgs(['a.test.ts', 'b.test.ts'], '/tmp/c/0', false)).toEqual([
    'bun',
    'test',
    '--coverage',
    '--coverage-reporter=lcov',
    '--coverage-dir=/tmp/c/0',
    './a.test.ts',
    './b.test.ts',
  ]);
  expect(coveredArgs(['a.test.ts'], '/tmp/c/0', true)).toContain('--isolate');
  // With a timings cache, a junit report beside the lcov — before the files, where bun reads flags.
  expect(coveredArgs(['a.test.ts'], '/tmp/c/0', false, undefined, true).slice(-3)).toEqual([
    '--reporter=junit',
    `--reporter-outfile=${join('/tmp/c/0', 'junit.xml')}`,
    './a.test.ts',
  ]);
});

/** A two-directory app: `double` is called by one test and only LOADED by the other. */
async function fixtureApp(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ultimate-covered-run-'));
  await Bun.write(
    join(root, 'apps/web/app/math.ts'),
    [
      'export function double(n: number): number {',
      '  // doubled, never squared',
      '  return n * 2;',
      '}',
      'export function never(): number {',
      '  return 1;',
      '}',
      '',
    ].join('\n'),
  );
  await Bun.write(
    join(root, 'apps/web/app/math.test.ts'),
    "import { expect, test } from 'bun:test';\nimport { double } from './math';\ntest('doubles', () => {\n  expect(double(2)).toBe(4);\n});\n",
  );
  await Bun.write(
    join(root, 'apps/web/site/loads.test.ts'),
    "import { expect, test } from 'bun:test';\nimport * as math from '../app/math';\ntest('loads', () => {\n  expect(typeof math.double).toBe('function');\n});\n",
  );
  await Bun.write(
    join(root, 'apps/web/app/unloaded.ts'),
    'export const answer = (): number => 42;\n',
  );
  return root;
}

describe('runCovered', () => {
  test('two processes fold to what the suite covered, and the lcov parts are gone after', async () => {
    const root = await fixtureApp();
    try {
      const commands: (readonly string[])[] = [];
      const workerIds: (string | undefined)[] = [];
      const runner: Runner = (command, options) => {
        commands.push(command);
        workerIds.push(options.env?.['ULTIMATE_TEST_WORKER']);
        return exec(command, options);
      };
      const run = await runCovered({
        root,
        runner,
        files: ['apps/web/site/loads.test.ts', 'apps/web/app/math.test.ts'],
        workers: 2,
        sliceFiles: 1,
        widthReason: '2 workers (test)',
      });
      expect(run.ok).toBe(true);
      expect(run.findings).toEqual([]);
      expect(run.tests).toEqual({ ran: 2, skipped: 0 });
      expect(run.workers).toBe(2);
      expect(run.widthReason).toBe('2 workers (test)');
      expect(commands).toHaveLength(2);
      expect([...workerIds].sort()).toEqual(['0', '1']);
      const math = run.coverage['apps/web/app/math.ts'];
      if (math === undefined) expect.unreachable('math.ts was loaded by both processes');
      // The line the calling process ran is covered; the comment the loading process listed as
      // unrun is not a line at all; the function nothing called is uncovered.
      expect(math.hit).toContain(3);
      expect(math.miss).not.toContain(2);
      expect(math.miss).toContain(5);
      expect(math.funcsHit).toBe(1);
      expect(math.funcsFound).toBe(2);
      // Only the app's own tree: no test file's own record is dropped here, but nothing outside
      // `apps/` and `packages/` is kept.
      expect(Object.keys(run.coverage).every((file) => /^(apps|packages)\//.test(file))).toBe(true);
      expect(existsSync(join(root, COVERAGE_DIR, `unit-${String(process.pid)}`))).toBe(false);

      const measure = await measureCoverage(root, run.coverage, undefined);
      const unloaded = measure.losses.find((loss) => loss.file === 'apps/web/app/unloaded.ts');
      expect(unloaded).toEqual({
        file: 'apps/web/app/unloaded.ts',
        uncovered: 1,
        lines: 1,
        unloaded: true,
      });
      expect(measure.files).toBe(2);
      expect(measure.lines).toBeLessThan(100);
      expect(measure.funcsFound).toBe(3);
      expect(measure.funcsHit).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('with a timings cache: slowest slice first, each file timed and kept, the slowest named', async () => {
    const root = await fixtureApp();
    try {
      const cache = join(root, '.x', 'test-timings.json');
      // An earlier run says `loads` is the slow one: it must start first, though it sorts last.
      await Bun.write(
        cache,
        JSON.stringify({
          version: 1,
          files: {
            'apps/web/site/loads.test.ts': 9_000,
            'apps/web/app/math.test.ts': 1,
            'gone.test.ts': 1,
          },
        }),
      );
      const commands: (readonly string[])[] = [];
      const runner: Runner = (command, options) => {
        commands.push(command);
        return exec(command, options);
      };
      const files = ['apps/web/app/math.test.ts', 'apps/web/site/loads.test.ts'];
      const run = await runCovered({
        root,
        runner,
        files,
        workers: 1,
        sliceFiles: 1,
        timings: cache,
      });
      expect(run.ok).toBe(true);
      expect(commands.map((command) => command.at(-1))).toEqual([
        './apps/web/site/loads.test.ts',
        './apps/web/app/math.test.ts',
      ]);
      expect(commands[0]).toContain('--reporter=junit');
      // The cache now holds this run's own measurement of both, and keeps what it did not run.
      const kept = (await Bun.file(cache).json()) as { files: Record<string, number> };
      expect(Object.keys(kept.files).sort()).toEqual([
        'apps/web/app/math.test.ts',
        'apps/web/site/loads.test.ts',
        'gone.test.ts',
      ]);
      expect(kept.files['apps/web/site/loads.test.ts']).toBeLessThan(9_000);
      expect(run.slowest?.map((slow) => slow.file).sort()).toEqual([...files].sort());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('two shards run the processes one machine runs, and fold to its number', async () => {
    const root = await fixtureApp();
    try {
      // Two tests of one directory, each calling one of math.ts's two functions, between two small
      // directories one shard gets both of: packed by themselves they would be one process.
      const calls = {
        'alone/one': 'double',
        'calls/double': 'double(2)',
        'calls/never': 'never()',
        'loads/one': 'never',
      };
      const files = Object.keys(calls).map((name) => `apps/web/app/${name}.test.ts`);
      for (const [name, call] of Object.entries(calls)) {
        await Bun.write(
          join(root, `apps/web/app/${name}.test.ts`),
          `import { expect, test } from 'bun:test';\nimport { double, never } from '../math';\ntest('runs', () => {\n  expect([typeof double, typeof never, ${call}]).toBeDefined();\n});\n`,
        );
      }
      const processes: string[][] = [];
      const runner: Runner = (command, options) => {
        processes.push(command.filter((arg) => arg.endsWith('.test.ts')));
        return exec(command, options);
      };
      const hits = async (shards: readonly (readonly string[])[], corpus?: readonly string[]) => {
        processes.length = 0;
        const parts: CoverageMap[] = [];
        for (const shard of shards) {
          const run = await runCovered({
            root,
            runner,
            files: shard,
            workers: 1,
            sliceFiles: 2,
            ...(corpus === undefined ? {} : { corpus }),
          });
          expect(run.ok).toBe(true);
          parts.push(run.coverage);
        }
        return {
          funcs: mergeCoverage(parts)['apps/web/app/math.ts']?.funcsHit,
          processes: [...processes].sort(),
        };
      };
      const deal = (groups?: readonly (readonly string[])[]) =>
        [1, 2].map((index) => shardFiles(files, { index, total: 2 }, {}, groups).files);

      const machine = await hits([files]);
      expect(machine.funcs).toBe(2);
      expect(machine.processes).toHaveLength(3);
      expect(await hits(deal(coverageSlices(files, 2)), files)).toEqual(machine);
      // Dealt one file at a time, the directory is torn: no process called both functions.
      expect((await hits(deal())).funcs).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a shard cut another way than its corpus is refused, never run with fewer tests', async () => {
    const started: (readonly string[])[] = [];
    const runner: Runner = (command, options) => {
      started.push(command);
      return exec(command, options);
    };
    const corpus = ['a/one.test.ts', 'b/one.test.ts', 'b/two.test.ts', 'c/one.test.ts'];
    const run = (files: readonly string[], sliceFiles: number, whole = corpus) =>
      runCovered({ root: tmpdir(), runner, files, corpus: whole, workers: 1, sliceFiles });
    // Half of `b`'s slice; the same shard under another cap; a file the corpus does not list.
    const torn = [
      [run(['a/one.test.ts', 'b/one.test.ts'], 2), 'b/one.test.ts'],
      [run(['b/one.test.ts', 'b/two.test.ts'], 4), 'b/one.test.ts'],
      [run(['c/one.test.ts', 'd/one.test.ts'], 1), 'd/one.test.ts'],
    ] as const;
    for (const [shard, dropped] of torn) {
      const refused = await shard.catch((error: unknown) => error);
      expect(refused).toMatchObject({ code: 'X_VERIFY_SHARD_INVALID' });
      expect(String((refused as { cause?: unknown }).cause)).toContain(`would not run, ${dropped}`);
    }
    expect(started).toEqual([]);
  });

  test('a red slice is X_TEST_FAILED with its output, and the parts are still removed', async () => {
    const root = await fixtureApp();
    try {
      await Bun.write(
        join(root, 'apps/web/app/red.test.ts'),
        "import { expect, test } from 'bun:test';\ntest('red', () => {\n  expect(1).toBe(2);\n});\n",
      );
      const run = await runCovered({
        root,
        runner: exec,
        files: ['apps/web/app/red.test.ts', 'apps/web/site/loads.test.ts'],
        workers: 1,
        sliceFiles: 1,
        isolate: true,
      });
      expect(run.ok).toBe(false);
      expect(run.findings.map((finding) => finding.code)).toEqual(['X_TEST_FAILED']);
      expect(run.findings[0]?.fix).toContain('x test unit');
      expect(run.findings[0]?.fix).toContain('--isolate');
      expect(run.findings[0]?.cause).toEndWith('; failing: apps/web/app/red.test.ts');
      expect(run.findings[0]?.fix).toContain('apps/web/app/red.test.ts');
      expect(run.output).toContain('red');
      expect(run.output).not.toContain('loads.test.ts');
      expect(run.tests).toEqual({ ran: 2, skipped: 0 });
      expect(existsSync(join(root, COVERAGE_DIR, `unit-${String(process.pid)}`))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('the machine lease narrows the pool, marks the children, and is given back', async () => {
    const root = await fixtureApp();
    try {
      let released = 0;
      const held: (string | undefined)[] = [];
      const runner: Runner = (command, options) => {
        held.push(options.env?.['ULTIMATE_HEAVY_HOLD']);
        return exec(command, options);
      };
      const run = await runCovered({
        root,
        runner,
        files: ['apps/web/site/loads.test.ts', 'apps/web/app/math.test.ts'],
        workers: 2,
        sliceFiles: 1,
        widthReason: '2 workers (test)',
        lease: async (want) => {
          expect(want).toBe(2);
          return {
            count: 1,
            env: { ULTIMATE_HEAVY_HOLD: '/ledger/holds/this-run' },
            release: () => {
              released += 1;
            },
          };
        },
      });
      expect(run.ok).toBe(true);
      expect(run.workers).toBe(1);
      expect(run.widthReason).toContain('ran 1 at once (peak), planned 2');
      expect(held).toEqual(['/ledger/holds/this-run', '/ledger/holds/this-run']);
      expect(released).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
