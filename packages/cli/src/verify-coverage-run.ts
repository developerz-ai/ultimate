// An app's `unit` step, run so its coverage can be read: the suite as a pool of plain `bun test`
// processes over fixed slices, each writing its own lcov, folded by `coverage-lcov.ts`'s rule.
//
// NOT `bun test --parallel` with `--coverage` added, which is the obvious form and was measured
// first (2026-10-01, Bun 1.4.0, `examples/dummy`, 53 unit files): Bun's own cross-worker merge is
// a union, so the SAME tree read 59.9% of lines at four workers, 65.0% at two and 65.5% in one
// process. A floor that moves with the core count is not a floor. Per-process lcov folded here
// read 65.90% at 2, 4 and 8 processes.
//
// It costs nothing measurable: four slice processes took 9.7 s against 12.4 s for `--parallel=4`
// over the same files, on a loaded 12-core box.
//
// ORDER, NOT MEMBERSHIP, FOLLOWS THE CLOCK. Each slice also writes a junit report; its per-file
// durations go into the run's timings cache (`TEST_TIMINGS_FILE`, `test-timings.ts`) and the NEXT
// run starts the slices longest-first from it. The slices themselves stay a pure function of the
// file list — the coverage a slice measures never depends on a cache. Measured on one adopter's app
// (1 192 files, 102 slices, 8 processes): sorted order 64.1 s, longest-first 56.3 s, the floor
// 56.1 s — the pool used to start its 50 s slice last.

// why: Bun ships no recursive delete and no path-join primitive; the lcov parts live under `.x/`.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; `posix.basename` names the module an island chunk was imported by.
import { dirname, join, posix } from 'node:path';
import { ISLAND_COVERAGE_ENV, ISOLATED_ENV } from '@ultimat3/testing';
import type { ChunkPart } from './coverage-island';
import { ISLAND_MAPS_DIR, readChunkMaps, withIslandChunks } from './coverage-island';
import type { CoverageMap } from './coverage-lcov';
import { fileCoverageOf, mergeCoverage, parseLcov } from './coverage-lcov';
import type { ExecResult, Runner } from './exec';
import { execOutput } from './exec';
import { msg } from './messages';
import { countsOf } from './test-counts';
import { testEnvOverrides } from './test-dotenv';
import { failureOf, namingMemory } from './test-failure';
import { judgeFinished } from './test-finished';
import { anchored } from './test-shards';
import type { MachineLease } from './test-slots';
import {
  costOf,
  junitDurations,
  loadTimings,
  longestFirst,
  recordTimings,
  slowestOf,
} from './test-timings';
import { failingFiles } from './test-verdict';
import { reachedWidth } from './test-workers';
import type { MachinePace } from './verify-pace';
import { defaultTimeoutArgs, paceEnv } from './verify-pace';
import { VerifyShardInvalidError } from './verify-shard';
import type { StepOutcome } from './verify-step';
import { everyFileEnv, forReader, readableTestOutput } from './verify-test-output';

/**
 * Test files per process. Small enough that a process is thrown away before its heap grows with
 * the corpus (`test-batches.ts`), large enough that the ~0.3 s a process costs to start is noise.
 */
export const COVERAGE_SLICE_FILES = 16;

/** Where a run's lcov parts are written, under the app root — removed when the run has read them. */
export const COVERAGE_DIR = '.x/coverage';

/**
 * The slices one run is spent as: a pure function of the sorted file list, never of the machine,
 * so the measured number is the same on a laptop and on a runner. A directory's tests stay in one
 * slice — function coverage is the best one process reached (`mergeFileCoverage`), and the tests
 * that cover a file sit beside it — and only a directory larger than the cap is cut.
 */
export function coverageSlices(
  files: readonly string[],
  cap: number = COVERAGE_SLICE_FILES,
): readonly (readonly string[])[] {
  const byDir = new Map<string, string[]>();
  for (const file of [...new Set(files)].sort()) {
    const dir = dirname(file);
    const list = byDir.get(dir) ?? [];
    list.push(file);
    byDir.set(dir, list);
  }
  const slices: string[][] = [];
  let open: string[] = [];
  const close = (): void => {
    if (open.length > 0) slices.push(open);
    open = [];
  };
  for (const group of byDir.values()) {
    if (group.length > cap) {
      close();
      for (let at = 0; at < group.length; at += cap) slices.push(group.slice(at, at + cap));
    } else {
      if (open.length + group.length > cap) close();
      open.push(...group);
    }
  }
  close();
  return slices;
}

export interface CoveredRunOptions {
  readonly root: string;
  readonly runner: Runner;
  /** Paths relative to `root`. */
  readonly files: readonly string[];
  readonly workers: number;
  readonly isolate?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly widthReason?: string;
  readonly lease?: MachineLease;
  /** Test files per process. Absent is `COVERAGE_SLICE_FILES`; a test cuts smaller. */
  readonly sliceFiles?: number;
  /**
   * Every file of the suite when `files` is one shard of it, dealt in whole slices (`shardFiles`).
   * The slices are cut from it: cut from the shard's own files they would pack differently, and
   * measure another number than one machine does.
   */
  readonly corpus?: readonly string[];
  /** The machine's pace (`verify-pace.ts`): each test's default and declared deadline stretch by it. */
  readonly pace?: MachinePace;
  /**
   * The timings cache (`TEST_TIMINGS_FILE` under the root): the slices start longest-first from it,
   * and every file's duration this run measured is written back. Absent: sorted order, nothing kept.
   */
  readonly timings?: string;
  /**
   * What the step runs beside the suite (`verify-tests.ts`: the factory lint, the seed run), each on
   * a worker that has no slice left to take — never beside `workers` slices, so the step's width and
   * memory stay the plan's. Started here whatever the suite's verdict; the caller reads the answers.
   */
  readonly beside?: readonly (() => Promise<unknown>)[];
}

export interface CoveredRun extends StepOutcome {
  /** Every file any slice loaded, by the path Bun wrote — relative to `root`. */
  readonly coverage: CoverageMap;
}

/** The slice's junit report, beside its lcov: one `<testsuite>` per file, with its duration. */
export const JUNIT_FILE = 'junit.xml';

/**
 * One slice's argv. An explicit file list, never a re-glob, for `testArgs`' reason. `junit` adds
 * the report the per-file durations are read from — Bun still prints to the terminal beside it.
 */
export const coveredArgs = (
  files: readonly string[],
  dir: string,
  isolate: boolean,
  pace?: MachinePace,
  junit = false,
): readonly string[] => [
  'bun',
  'test',
  ...(isolate ? ['--isolate'] : []),
  ...defaultTimeoutArgs(pace),
  '--coverage',
  '--coverage-reporter=lcov',
  `--coverage-dir=${dir}`,
  ...(junit ? ['--reporter=junit', `--reporter-outfile=${join(dir, JUNIT_FILE)}`] : []),
  ...files.map(anchored),
];

/**
 * The slices of this run: every one of its corpus, or those a shard was dealt. A shard that holds
 * part of a slice was cut from another list or by another cap than its corpus is here. Those files
 * would run nowhere and `x verify merge` would still count them, so that is refused, never skipped.
 */
function slicesOf(
  options: Pick<CoveredRunOptions, 'files' | 'corpus' | 'sliceFiles'>,
): readonly (readonly string[])[] {
  const own = new Set(options.files);
  const slices = coverageSlices(options.corpus ?? options.files, options.sliceFiles).filter(
    (slice) => slice.every((file) => own.has(file)),
  );
  const run = new Set(slices.flat());
  const dropped = [...own].filter((file) => !run.has(file)).sort();
  if (dropped.length > 0) {
    throw new VerifyShardInvalidError({
      reason: `${String(dropped.length)} of the shard's ${String(own.size)} files would not run, ${String(dropped[0])} first: the shard and its corpus were cut differently`,
      fix: 'runCovered({ files, corpus, sliceFiles })   // the corpus and the cap `shardFiles` was dealt its groups from',
    });
  }
  return slices;
}

export async function runCovered(options: CoveredRunOptions): Promise<CoveredRun> {
  const slices = slicesOf(options);
  const want = Math.max(1, Math.min(Math.trunc(options.workers), slices.length));
  const lease = await options.lease?.(want);
  const width = Math.min(want, lease?.count ?? want);
  const base = join(options.root, COVERAGE_DIR, `unit-${String(process.pid)}`);
  const isolate = options.isolate === true;
  const env = options.env ?? Bun.env;
  const overrides = {
    ...testEnvOverrides(options.root, env),
    ...everyFileEnv(env),
    ...(isolate ? { [ISOLATED_ENV]: '1' } : {}),
    ...lease?.env,
    ...paceEnv(options.pace),
  };
  const results = new Array<ExecResult>(slices.length);
  // Longest first by what earlier runs measured; the slices and their indices are unchanged.
  const known = options.timings === undefined ? {} : await loadTimings(options.timings);
  const order = longestFirst(slices.map((slice) => costOf(known, slice)));
  let next = 0;
  const beside = [...(options.beside ?? [])];
  // Each pool worker names its own numbered test database, as `--parallel`'s workers do.
  const worker = async (slot: number): Promise<void> => {
    while (next < order.length) {
      const index = order[next] as number;
      next += 1;
      results[index] = await options.runner(
        coveredArgs(
          slices[index] as readonly string[],
          join(base, String(index)),
          isolate,
          options.pace,
          options.timings !== undefined,
        ),
        {
          cwd: options.root,
          ...(lease?.fds === undefined || lease.fds.length === 0 ? {} : { inheritFds: lease.fds }),
          env: {
            ...overrides,
            ULTIMATE_TEST_WORKER: String(slot),
            // Where `mountIsland` records each chunk's source map, so the chunk's lines can be
            // credited to the island source rather than to a temp file the cut below drops.
            [ISLAND_COVERAGE_ENV]: join(base, String(index), ISLAND_MAPS_DIR),
          },
        },
      );
    }
    for (let job = beside.shift(); job !== undefined; job = beside.shift()) await job();
  };
  let parts: SlicePart[];
  let coverage: CoverageMap;
  let measured: Record<string, number> = {};
  try {
    await Promise.all(Array.from({ length: width }, (_, slot) => worker(slot)));
    parts = await Promise.all(slices.map((_, index) => readPart(join(base, String(index)))));
    coverage = await withIslandChunks(
      options.root,
      mergeCoverage(parts.map((part) => part.own)),
      parts,
    );
    if (options.timings !== undefined) {
      const reports = await Promise.all(
        slices.map((_, index) => readReport(join(base, String(index)))),
      );
      measured = Object.assign({}, ...reports.map(junitDurations));
      await recordTimings(options.timings, measured);
    }
  } finally {
    lease?.release();
    await rm(base, { recursive: true, force: true });
  }
  const plan = { workers: width, type: 'unit', ...(isolate ? { isolate: true } : {}) } as const;
  const finished = await judgeFinished({
    root: options.root,
    processes: results.map((result, index) => ({ result, files: slices[index] ?? [] })),
    plan,
    env,
  });
  const first = results.find((result) => !result.ok);
  const output = results
    .map((result, index) =>
      result.ok && !finished.unfinished.has(index)
        ? undefined
        : [
            msg('cli.test.batch', {
              batch: index + 1,
              batches: results.length,
              files: slices[index]?.length ?? 0,
            }),
            execOutput(result),
          ].join('\n'),
    )
    .filter((text) => text !== undefined)
    .join('\n');
  const findings = [
    ...(first === undefined
      ? []
      : [
          namingMemory(
            failureOf(first.code, options.files.length, plan, failingFiles(output, options.files)),
            results,
            width,
          ),
        ]),
    ...finished.findings,
  ];
  return {
    ok: findings.length === 0,
    findings,
    ...(finished.warnings.length === 0 ? {} : { warnings: finished.warnings }),
    ...(finished.neverRan === undefined ? {} : { neverRan: finished.neverRan }),
    workers: width,
    ...(options.widthReason === undefined
      ? {}
      : { widthReason: reachedWidth(width, want, options.widthReason) }),
    tests: countsOf(results),
    ...(findings.length === 0 ? {} : { output: readableTestOutput(forReader(output, env)) }),
    ...(Object.keys(measured).length === 0 ? {} : { slowest: slowestOf(measured, options.files) }),
    coverage,
  };
}

/** A slice's junit report, or `''` when it wrote none (it died first): no durations, no throw. */
const readReport = (dir: string): Promise<string> =>
  Bun.file(join(dir, JUNIT_FILE))
    .text()
    .catch(() => '');

/** One slice's lcov: its own tree's records, and what the island chunks need to be credited. */
interface SlicePart extends ChunkPart {
  readonly own: CoverageMap;
}

/**
 * One slice's lcov as a map, kept to the app's own tree: a slice loads a thousand framework files
 * for every hundred of the app's, and none of those is what the floor measures. No file is no
 * coverage — the slice died before writing it, and its exit code already says so.
 *
 * The chunk records ride beside it: `mountIsland` imports an island chunk from a temp file, so
 * its record names no app path, and its lines are credited back to the sources its recorded map
 * names once every slice is folded (`coverage-island.ts`).
 */
async function readPart(dir: string): Promise<SlicePart> {
  const file = Bun.file(join(dir, 'lcov.info'));
  if (!(await file.exists())) return { own: {}, records: [], maps: new Map() };
  const records = parseLcov(await file.text());
  const own = Object.fromEntries(
    records
      .filter((record) => /^(?:apps|packages)\//.test(record.file))
      .map((record) => [record.file, fileCoverageOf(record)]),
  );
  const maps = await readChunkMaps(dir);
  // Only the chunks are kept past this slice: every slice's whole record list is the corpus again.
  const chunks = records.filter((record) => maps.has(posix.basename(record.file)));
  return { own, records: chunks, maps };
}
