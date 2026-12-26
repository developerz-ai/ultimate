// Spending the selected test files: the argv one `bun test` run gets, and the command that
// reproduces it exactly. Split out of cmd-test.ts because a printed reproduction is only true if
// it carries every input to the run — that rule is this file's, and argv parsing is that one's.
//
// ONE PROCESS PER BATCH, N WORKERS. Until 2026-09-27 it was one process for the whole selection;
// a worker's heap grows with every file it runs, so that process's peak grew with the corpus, and
// `test-batches.ts` now spends each pass as a few `--parallel=N` processes in sequence — the
// measurement is its header. Everything below still holds inside a batch.
//
// ONE PROCESS, N WORKERS, `As of 2026-08-27`. This file used to pack the files into N bins itself
// (largest-first greedy over file SIZE) and `Promise.all` one `bun test` per bin. Bun 1.4 runs the
// pool itself — `--parallel=N`, which starts each file on the next free worker — so the packer is
// deleted rather than improved.
//
// THE PACKER WAS NOT COSTING TIME, AND THAT IS THE FINDING. Four interleaved runs of each form,
// one machine, the same 1296-file unit corpus, 8 workers:
//
//   8x `bun test --isolate`, hand-packed   58.2s  60.0s  65.0s  66.5s
//   1x `bun test --parallel=8`             54.5s  57.8s  61.7s  64.5s
//
// Within noise of each other, because both are already work-bound. `--update-timings` measures the
// corpus at 436.7s of file time, so eight workers cannot beat 54.6s however the files are dealt,
// and the slowest single file is 20.5s — far under that floor, so no one file sets it either. A
// greedy pack of 1296 small items lands near-optimal by accident, which is why bytes being a poor
// proxy for time never showed up as a wall. The change buys the DELETION, not the seconds: this
// file's packer and its `Shard` type gone, one process instead of eight, and Bun's own summary
// instead of eight merged ones (issue #342).
//
// `--timings` WAS REFUSED FOR THE SAME REASON (until 22.7, below). Bun will start the slowest files first from a
// recorded timings file, but there is at most the ~5s between the measured 59.8s median and the
// 54.6s floor in it — against a committed JSON that goes stale on every test edit and that nothing
// in the gate would notice had gone stale. 22.7 uses it differently: a LOCAL cache under `.x/`
// (`TEST_TIMINGS_FILE`), rewritten by every run, so it cannot go stale and nothing is committed.
//
// TWO THINGS THE OLD SPLIT OWNED AND BUN NOW OWNS. `--parallel` implies `--isolate`, so the
// per-FILE module registry that made an arbitrary partition safe at all is unchanged. Isolation is
// not per-file memory by itself: through Bun 1.4.5 a finished file's global object was never freed
// while any `Bun.plugin` handler was registered (1.5.0, the floor, frees it). Only an isolated
// run's children get `ULTIMATE_TEST_ISOLATED=1` (`isolatedRun`), and it is still a LIVE input:
// `@ultimat3/testing`'s preload skips the shared-worker resets (action paths, meter, rate limit,
// refusal log, lifecycle) when it is set. Only the per-file plugin clearing stopped reading it,
// since the runtime frees each file's global itself (`isolated-plugins.ts`). And the
// per-WORKER database survives untouched: `@ultimat3/testing`'s `workerId` already read
// `BUN_TEST_WORKER_ID` as its second key, which is exactly what Bun sets, 1..N, one per real
// process (probed on 1.4.0).

// why: Bun ships no path-join primitive; the timings cache lives under the run's root.
import { join } from 'node:path';

import { E2E_NAMED_OPT_OUT_ENV, ISOLATED_ENV } from '@ultimat3/testing';
import type { AffectedSelection } from './affected';
import type { ExecResult, Runner } from './exec';
import { msg } from './messages';
import type { CommandResult, JsonValue, StepResult } from './output';
import { testEnvOverrides } from './test-dotenv';
import { failureOf } from './test-failure';
import type { MachineLease } from './test-slots';

/** Bun's per-file durations, cached under the run's root and refreshed by every parallel run. */
export const TEST_TIMINGS_FILE = '.x/test-timings.json';

import { runBatches, testBatches } from './test-batches';
import { countsOf } from './test-counts';
import { judgeFinished } from './test-finished';
import { tidyBeforeTestRun } from './test-housekeeping';
import { testPasses } from './test-passes';
import { type ReproduceOptions, reproduceFor, reproduceWords } from './test-reproduce';
import type { TestFile } from './test-select';
import { loadTimings, SLOWEST_KEPT, slowestOf } from './test-timings';
import { allSkippedFinding, failingFiles } from './test-verdict';
import { skippedNeeds } from './test-verdict-needs';
import { BATCH_FILES_PER_WORKER, SHARED_BATCH_FILES_PER_WORKER } from './test-workers';
import { appE2eRun, drivesBrowser, type E2eRun, isAppRoot } from './verify-e2e';
import { neverRanIn, verifySummary, withNeverRan } from './verify-summary';
import { everyFileEnv, forReader, readableTestOutput } from './verify-test-output';
import type { TestType } from './verify-tests';

/**
 * The argv for one run. An explicit file list, never a re-glob: discovery already decided which
 * files belong to this type, and a child that globs again can pick up a file the selection removed.
 *
 * `--parallel=N` over the selection, sorted, so two runs over one corpus hand Bun the same list.
 * One CI job's share of the corpus is `x verify --only unit --shard i/n` (`verify-shard.ts`), never
 * a flag here: `x test --worker I` was a second, 0-based, unhashed split of the same suite.
 */
export function testArgs(input: {
  readonly files: readonly string[];
  readonly workers: number;
  /**
   * Everything after a bare `--`, handed to `bun test` verbatim and BEFORE the file list, which is
   * where bun reads its flags. `ParsedArgs.passthrough` had no reader anywhere until 2026-09, so
   * `x test unit -- --coverage --bail` parsed both flags, carried them through the command and
   * dropped them on the floor — a run that reported exactly what a coverage run reports, with no
   * coverage measured. `CommandSpec.passthrough` is what keeps the other commands from doing the
   * same in silence: they refuse the `--` instead.
   */
  readonly passthrough?: readonly string[];
  /**
   * A fresh global per FILE. Off by default since 22.7 — `--parallel` implies it, so the default
   * run says `--no-isolate` — and on for a repository whose `x.verify.json` says `"isolate": true`
   * or a caller's `--isolate`. Measured, 4 workers: the framework's unit corpus 168s isolated,
   * 77s not; a third of one adopter's corpus 85-107s isolated, 20s not (`test-workers.ts`).
   */
  readonly isolate?: boolean;
  /**
   * A per-file durations cache (`TEST_TIMINGS_FILE`): Bun starts the slowest files first from it
   * and rewrites it after the run, so the last straggler is never the file that started last.
   * Parallel form only; a caller's own `--timings` wins.
   */
  readonly timings?: string;
}): readonly string[] {
  const files = [...input.files].sort().map(anchored);
  const extra = input.passthrough ?? [];
  const isolate =
    extra.includes('--isolate') || (input.isolate === true && !extra.includes('--no-isolate'));
  const bare = extra.filter((arg) => arg !== '--isolate' && arg !== '--no-isolate');
  return [
    'bun',
    'test',
    `--parallel=${String(input.workers)}`,
    ...(isolate ? [] : ['--no-isolate']),
    ...(input.timings === undefined || bare.some((arg) => arg.startsWith('--timings'))
      ? []
      : [`--timings=${input.timings}`, '--update-timings']),
    ...bare,
    ...files,
  ];
}

/**
 * A root-relative test file as `bun test` must receive it: `./pkg/a.test.ts`. A bare path is a
 * SUBSTRING filter, so `pkg/a.test.ts` also runs a git-ignored `tmp/copy/pkg/a.test.ts`.
 */
export const anchored = (file: string): string =>
  file.startsWith('./') || file.startsWith('/') ? file : `./${file}`;

/**
 * The files an argv selects, flags stripped and `./` anchors read back off. `bun test` takes its file list positionally, so this
 * is the inverse of `testArgs` and the one thing a test asserting "what did the child get?" needs
 * — the flag COUNT is not fixed (`--no-isolate` and the timings pair come and go), and a
 * test slicing a hardcoded prefix length reads a flag as a filename the day that changes.
 */
export const filesIn = (command: readonly string[]): readonly string[] =>
  command
    .slice(2)
    .filter((arg) => !arg.startsWith('--'))
    .map((arg) => (arg.startsWith('./') ? arg.slice(2) : arg));

export interface RunShardsOptions {
  readonly root: string;
  readonly runner: Runner;
  readonly files: readonly TestFile[];
  readonly workers: number;
  readonly filter?: string;
  readonly type?: TestType;
  /**
   * Set when `--sample` narrowed `files`: `kept` is what survived, `total` what discovery found.
   * Carried rather than counted from what ran: a pass runs part of the sample, never the corpus.
   */
  readonly sample?: { readonly kept: number; readonly total: number };
  /** Passed straight to `reproduceFor`: see `ReproduceOptions.affected`. */
  readonly affected?: AffectedSelection;
  /** Everything after the caller's `--`, forwarded to every pass and printed in the reproduce. */
  readonly passthrough?: readonly string[];
  /**
   * This process's own environment, as `exec.ts` would otherwise hand it whole to the spawned
   * child. Optional and defaulted to `Bun.env`: every real caller's is `Bun.env` already (`x
   * test`/`x verify` read `CommandContext.env`, itself `Bun.env`), so the default is not a
   * fallback so much as a seam this file's own tests use to hand it a fixture instead.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** A fresh global per file (`x.verify.json` `"isolate": true`, or `--isolate`). Default off. */
  readonly isolate?: boolean;
  /** `--seed`: handed to the children by the caller's runner, printed back in the reproduce. */
  readonly seed?: number;
  /** The machine-pool lease (`test-slots.ts`), for a default-width run. */
  readonly lease?: MachineLease;
}

const isolatedRun = (options: RunShardsOptions): boolean => {
  const extra = options.passthrough ?? [];
  return (
    extra.includes('--isolate') || (options.isolate === true && !extra.includes('--no-isolate'))
  );
};

/**
 * The reproduction's inputs for ONE pass: `workers` is that pass's real width, not the ask, and
 * `type` is the pass's own when the split gave it one — `x test live --workers 1` reruns exactly
 * the files that failed, where the whole invocation's flags would rerun the corpus around them.
 */
const planOf = (
  options: RunShardsOptions,
  pass: { readonly workers: number; readonly type?: TestType },
): ReproduceOptions => ({
  workers: pass.workers,
  ...(options.filter === undefined ? {} : { filter: options.filter }),
  ...(pass.type === undefined ? {} : { type: pass.type }),
  ...(options.sample === undefined ? {} : { sample: options.sample.kept }),
  ...(options.affected === undefined ? {} : { affected: options.affected }),
  ...(options.isolate === true ? { isolate: true } : {}),
  ...(options.seed === undefined ? {} : { seed: options.seed }),
  ...(options.passthrough === undefined || options.passthrough.length === 0
    ? {}
    : { passthrough: options.passthrough }),
});

/** The environment the children saw: this process's, with the overrides applied (undefined unsets). */
const childEnv = (
  env: Readonly<Record<string, string | undefined>>,
  overrides: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> => {
  // A Map, never a keyed object: an env key is any string, `__proto__` included.
  const out = new Map(Object.entries(env));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) out.delete(key);
    else out.set(key, value);
  }
  return Object.fromEntries(out);
};

/**
 * ONE `bun test` PER BATCH, a pass being as many batches as `test-batches.ts` cuts it into, and
 * one pass unless the selection mixes serial files with the rest — `test-passes.ts` decides that,
 * and this spends it. Bun owns the pool inside a batch and hands each free worker the next file, so
 * nothing here decides which file runs where; see this file's header for what that measured.
 *
 * Sequential, never `Promise.all`: the whole point of a serial pass is that nothing runs beside
 * it. And every pass runs even after one fails — the caller asked for a suite, and a report that
 * stops at the first red step hides the rest of the answer.
 *
 * No `ULTIMATE_TEST_WORKER` here: a `--parallel` run has N processes and Bun numbers each with
 * `BUN_TEST_WORKER_ID`, which `@ultimat3/testing`'s `workerId` already reads.
 */
export async function runShards(options: RunShardsOptions): Promise<CommandResult> {
  // Computed ONCE per invocation, never per pass: every pass spawns from the same `root` and the
  // same parent env, so the leaked-key set cannot differ pass to pass.
  const env = options.env ?? Bun.env;
  const envOverrides: Record<string, string | undefined> = {
    ...testEnvOverrides(options.root, env),
    ...everyFileEnv(env),
    // Only an isolated run is told it is one. Bun 1.5 frees each finished file's global itself, so
    // the preload no longer clears `Bun.plugin` handlers on it (`isolated-plugins.ts`).
    ...(isolatedRun(options) ? { [ISOLATED_ENV]: '1' } : {}),
  };
  const passthrough = options.passthrough ?? [];
  const watching = passthrough.includes('--watch');
  const bailing = passthrough.some((arg) => arg === '--bail' || arg.startsWith('--bail='));
  const passes = testPasses({
    files: options.files,
    workers: options.workers,
    ...(options.type === undefined ? {} : { type: options.type }),
  });
  // What earlier runs left behind, swept before this one adds to it (#738).
  await tidyBeforeTestRun(options.root, options.env ?? Bun.env);
  const started = performance.now();
  const steps: StepResult[] = [];
  const spent: JsonValue[] = [];
  let batchCount = 0;
  let peak = 1;
  let ok = true;
  let exitCode = 0;
  const results: ExecResult[] = [];
  for (const pass of passes) {
    const files = pass.files.map((file) => file.path);
    // `-- --watch` is never split: it never exits, so a second batch would never start. Every
    // other pass is spent in `test-batches.ts`' batches, one `bun test` after another.
    const filesPerWorker = isolatedRun(options)
      ? BATCH_FILES_PER_WORKER
      : SHARED_BATCH_FILES_PER_WORKER;
    const batches = !watching ? testBatches(files, pass.workers, filesPerWorker) : [files];
    // The e2e pass runs as the gate's `e2e` step does: in an app with a browser, under the e2e
    // preload that spawns the app (`verify-e2e.ts`). Elsewhere its browser cases skip, as there.
    const e2e = pass.type === 'e2e';
    const launch = e2e && (await drivesBrowser(isAppRoot(options.root), env));
    const passRun = (command: readonly string[]): E2eRun =>
      launch
        ? appE2eRun({ root: options.root, command, env: envOverrides })
        : { command, env: e2e ? { ...envOverrides, [E2E_NAMED_OPT_OUT_ENV]: '1' } : envOverrides };
    const passEnv = passRun([]).env;
    const result = await runBatches({
      runner: options.runner,
      batches,
      stopOnFailure: bailing,
      workers: pass.workers,
      ...(watching ? {} : { filesPerWorker }),
      ...(options.lease === undefined ? {} : { lease: options.lease }),
      argsFor: (batch, width) =>
        passRun(
          testArgs({
            files: batch,
            workers: width,
            ...(options.passthrough === undefined ? {} : { passthrough: options.passthrough }),
            ...(options.isolate === undefined ? {} : { isolate: options.isolate }),
            timings: join(options.root, TEST_TIMINGS_FILE),
          }),
        ).command,
      options: {
        cwd: options.root,
        ...(Object.keys(passEnv).length === 0 ? {} : { env: passEnv }),
      },
    });
    // Processes that ran, not batches planned: a batch the lease narrowed ran as several.
    batchCount += result.processes;
    const plan = planOf(options, pass);
    // What ran, not what was asked: the machine lease may hold every batch below the plan.
    const reached = Math.max(1, ...result.widths);
    peak = Math.max(peak, reached);
    // `--watch` never ends, so it never has a summary to miss.
    const finished = watching
      ? undefined
      : await judgeFinished({
          root: options.root,
          processes: result.results.map((one, at) => ({
            result: one,
            files: result.files[at] ?? [],
          })),
          plan,
          env,
        });
    const passed = result.ok && (finished?.findings.length ?? 0) === 0;
    const tests = countsOf(result.results);
    const skipped =
      e2e &&
      !launch &&
      passed &&
      finished?.unfinished.size === 0 &&
      tests.ran === 0 &&
      tests.skipped > 0 &&
      tests.errors === undefined;
    const shown = forReader(result.output, env);
    const narrowed = reached < pass.workers;
    const label = narrowed
      ? msg('cli.test.narrowed', { peak: reached, planned: pass.workers })
      : `${pass.workers} worker(s)`;
    steps.push({
      name: `${pass.type === undefined ? label : `${pass.type} · ${label}`} · ${files.length} files${
        result.processes > 1 ? msg('cli.test.batches', { batches: result.processes }) : ''
      }`,
      ok: passed,
      ...(skipped ? { skipped: true, tests } : {}),
      durationMs: result.durationMs,
      // `output.ts` documents this field as absent for a NON-test step, so omitting it here made
      // `renderJson` describe the test step as one — recoverable only by parsing `name`.
      workers: reached,
      findings: [
        ...(result.ok
          ? []
          : [failureOf(result.code, files.length, plan, failingFiles(result.output, files))]),
        ...(finished?.findings ?? []),
      ],
      ...((finished?.warnings.length ?? 0) === 0 ? {} : { warnings: finished?.warnings ?? [] }),
      ...(finished?.neverRan === undefined ? {} : { neverRan: finished.neverRan }),
      output: passed ? shown : readableTestOutput(shown),
    });
    spent.push({
      ...(pass.type === undefined ? {} : { type: pass.type }),
      files: files.length,
      workers: pass.workers,
      ...(narrowed ? { peakWorkers: reached } : {}),
      ...(result.processes > 1 ? { batches: result.processes } : {}),
      ok: passed,
      ...(skipped ? { skipped: true, tests: { ...tests } } : {}),
      exitCode: passed ? 0 : result.code || 1,
      reproduce: reproduceFor(plan),
    });
    ok = ok && passed;
    if (exitCode === 0 && !passed) exitCode = result.code || 1;
    if (!skipped) results.push(...result.results);
  }
  const durationMs = Math.round(performance.now() - started);
  const fileCount = options.files.length;
  // Where the time went, from the cache every pass's `--update-timings` just rewrote: a file this
  // selection ran and nothing timed (a `--watch` run, a cache that could not be written) is left out.
  const timings = await loadTimings(join(options.root, TEST_TIMINGS_FILE));
  const slowest = slowestOf(
    timings,
    options.files.map((file) => file.path),
    SLOWEST_KEPT,
  );
  // Each pass's line names its own slowest, so a mixed run's serial half is not hidden by the rest.
  let timedSteps = steps.map((step, index) => {
    const own = slowestOf(timings, passes[index]?.files.map((file) => file.path) ?? []);
    return own.length === 0 ? step : { ...step, slowest: own };
  });
  // The width the RUN reached, which is the widest pass: a mixed selection whose serial half ran
  // one at a time did not become a one-worker run, and reporting it as one would misname the
  // reproduce a reader is handed.
  const workers = Math.max(1, ...passes.map((pass) => pass.workers));
  const plan = planOf(options, {
    workers,
    ...(options.type === undefined ? {} : { type: options.type }),
  });
  // `bun test` exits 0 over a run whose every test skipped itself: only the counts say nothing ran.
  const counts = countsOf(results);
  const skippedOnly = ok && !watching && counts.ran === 0 && counts.skipped > 0;
  if (skippedOnly) {
    const paths = passes.flatMap((pass, index) =>
      steps[index]?.skipped === true ? [] : pass.files.map((file) => file.path),
    );
    const declared = await skippedNeeds(options.root, paths);
    const finding = allSkippedFinding({
      ...(options.type === undefined ? {} : { type: options.type }),
      skipped: counts.skipped,
      files: paths,
      env: childEnv(options.env ?? Bun.env, envOverrides),
      rerun: reproduceWords(plan),
      ...(declared === undefined ? {} : { declared }),
    });
    timedSteps = timedSteps.map((step) =>
      step.skipped === true ? step : { ...step, ok: false, findings: [...step.findings, finding] },
    );
    ok = false;
    exitCode = 1;
  }
  const type = options.type;
  const typeParam = type === undefined ? {} : { type };
  const sample = options.sample;
  const data: JsonValue = {
    ...typeParam,
    workers,
    // Only when the machine held the run below `workers`, which stays the width to reproduce with.
    ...(peak < workers ? { peakWorkers: peak } : {}),
    files: fileCount,
    durationMs,
    ...(options.filter === undefined ? {} : { filter: options.filter }),
    ...(sample === undefined ? {} : { sample: { kept: sample.kept, total: sample.total } }),
    // Only when the split made more than one, so a single-pass run's JSON is byte-identical to
    // what it has always been — and a mixed one can never be read as if it were a single run.
    ...(spent.length > 1 ? { passes: spent } : {}),
    // Only when some pass was split, for the same reason: an unbatched run's JSON is unchanged.
    ...(batchCount > spent.length ? { batches: batchCount } : {}),
    // Absent when nothing was timed, so an untimed run's JSON is byte-identical to before.
    ...(slowest.length === 0 ? {} : { slowest: slowest.map((slow) => ({ ...slow })) }),
    ok,
    exitCode,
    reproduce: reproduceFor(plan),
  };
  // Named by suite: a step's own name here carries its width and file count.
  const unproven = steps.map(({ neverRan }, index) => ({
    name: passes[index]?.type ?? type ?? 'test',
    ...(neverRan === undefined ? {} : { neverRan }),
  }));
  const skipped = unproven.filter((_, index) => timedSteps[index]?.skipped === true);
  const summary = skippedOnly
    ? msg('cli.test.allSkipped', { label: type ?? 'test', skipped: counts.skipped })
    : ok
      ? msg(type === undefined ? 'cli.test.pass' : 'cli.test.type.pass', {
          ...typeParam,
          files: fileCount - neverRanIn(steps),
          workers: Math.min(peak, workers),
          ms: durationMs,
        })
      : msg(type === undefined ? 'cli.test.fail' : 'cli.test.type.fail', {
          ...typeParam,
          failed: steps.filter((step) => !step.ok).length,
          workers,
        });
  return {
    ok,
    command: 'test',
    summary:
      skipped.length === 0
        ? withNeverRan(summary, unproven)
        : verifySummary({
            results: timedSteps,
            failed: timedSteps.filter((step) => !step.ok).map((step) => step.name),
            skipped: skipped.map((step) => step.name),
            totalMs: durationMs,
          }),
    steps: timedSteps,
    ...(sample === undefined
      ? {}
      : { lines: [msg('cli.test.sampled', { ...sample, type: type ?? 'all' })] }),
    data,
    exitCode: ok ? 0 : 1,
  };
}
