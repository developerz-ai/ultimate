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
// not per-file MEMORY, though: on Bun 1.4.0 a finished file's global object is never freed while
// any `Bun.plugin` handler is registered, so every child gets `ULTIMATE_TEST_ISOLATED=1` and
// `@ultimat3/testing`'s preload clears the plugins after each file (`isolated-plugins.ts`). And the
// per-WORKER database survives untouched: `@ultimat3/testing`'s `workerId` already read
// `BUN_TEST_WORKER_ID` as its second key, which is exactly what Bun sets, 1..N, one per real
// process (probed on 1.4.0).

// why: Bun ships no path-join primitive; the timings cache lives under the run's root.
import { join } from 'node:path';
import { errorDocsUrl } from '@ultimat3/core';
import { ISOLATED_ENV } from '@ultimat3/testing';
import type { AffectedSelection } from './affected';
import type { ExecResult, Runner } from './exec';
import { msg } from './messages';
import type { CommandResult, Finding, JsonValue, StepResult } from './output';
import { quoteArg } from './shell-quote';
import { testEnvOverrides } from './test-dotenv';
import type { MachineLease } from './test-slots';

/** Bun's per-file durations, cached under the run's root and refreshed by every parallel run. */
export const TEST_TIMINGS_FILE = '.x/test-timings.json';

import { runBatches, testBatches } from './test-batches';
import { countsOf } from './test-counts';
import { tidyBeforeTestRun } from './test-housekeeping';
import { testPasses } from './test-passes';
import type { TestFile } from './test-select';
import { loadTimings, SLOWEST_KEPT, slowestOf } from './test-timings';
import { allSkippedFinding, failingFiles } from './test-verdict';
import { BATCH_FILES_PER_WORKER, SHARED_BATCH_FILES_PER_WORKER } from './test-workers';
import { appE2eRun, drivesBrowser, type E2eRun, isAppRoot } from './verify-e2e';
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
  const files = [...input.files].sort();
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
 * The files an argv selects, flags stripped. `bun test` takes its file list positionally, so this
 * is the inverse of `testArgs` and the one thing a test asserting "what did the child get?" needs
 * — the flag COUNT is not fixed (`--no-isolate` and the timings pair come and go), and a
 * test slicing a hardcoded prefix length reads a flag as a filename the day that changes.
 */
export const filesIn = (command: readonly string[]): readonly string[] =>
  command.slice(2).filter((arg) => !arg.startsWith('--'));

export interface ReproduceOptions {
  /** The *effective* worker count: the run clamps it to the file count, and the rerun follows. */
  readonly workers: number;
  readonly filter?: string;
  readonly type?: TestType;
  /** Files `--sample` kept, so the rerun samples the same corpus instead of the whole type. */
  readonly sample?: number;
  /**
   * The `--affected` narrowing, when there was one. The input most easily forgotten: `--affected`
   * decides which files exist to run at all, so a rerun without it selects the WHOLE corpus.
   */
  readonly affected?: AffectedSelection;
  /** What the caller put after `--`. It reaches `bun test`, so a rerun without it runs differently. */
  readonly passthrough?: readonly string[];
  /** The run was isolated per file; the rerun must be too. */
  readonly isolate?: boolean;
  /** The `simulateJobs` seed the run replayed: without it the rerun draws the default seeds. */
  readonly seed?: number;
}

/**
 * Every input to the run, printed back. The type, `--filter` and `--affected` decide which files
 * exist, `--sample` decides how many of them survive, `--workers` decides the width — drop any one
 * and the command still runs, over a different file set, which reproduces nothing.
 */
export function reproduceFor(options: ReproduceOptions): string {
  return `x ${quoteArg(reproduceWords(options))}`;
}

/** `reproduceFor`'s words after `x`, unquoted: each is quoted on its own (`quoteArg`) where pasted. */
export function reproduceWords(options: ReproduceOptions): readonly string[] {
  return [
    'test',
    ...(options.type === undefined ? [] : [options.type]),
    ...(options.filter === undefined ? [] : ['--filter', options.filter]),
    ...(options.sample === undefined ? [] : ['--sample', String(options.sample)]),
    // `--base` is emitted always rather than only when non-default: the default is `main`, and a
    // rerun days later against a moved `main` is a different diff wearing the same flag.
    ...(options.affected === undefined ? [] : ['--affected', '--base', options.affected.base]),
    ...(options.affected?.dirty === true ? ['--dirty'] : []),
    '--workers',
    String(options.workers),
    ...(options.isolate === true ? ['--isolate'] : []),
    ...(options.seed === undefined ? [] : ['--seed', String(options.seed)]),
    // Last, and after a `--` of its own, because that is where the caller typed it and where the
    // parser will find it again.
    ...(options.passthrough === undefined || options.passthrough.length === 0
      ? []
      : ['--', ...options.passthrough]),
  ];
}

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

/** The failing files shown in a cause; the rest are counted. */
const SHOWN_FAILING = 5;

/** `plan` narrowed to one file, alone: the rerun of a failure that is not the whole suite again. */
const narrowedTo = (plan: ReproduceOptions, file: string): ReproduceOptions => ({
  workers: 1,
  filter: file,
  ...(plan.type === undefined ? {} : { type: plan.type }),
  ...(plan.isolate === true ? { isolate: true } : {}),
  ...(plan.seed === undefined ? {} : { seed: plan.seed }),
  ...(plan.passthrough === undefined ? {} : { passthrough: plan.passthrough }),
});

/**
 * `X_TEST_FAILED`. With the failing files read out of bun's output, the cause names them and the
 * fix reruns the first one alone — rerunning the selection that just failed is the line the
 * reader already ran. Only when bun named no file is the fix the whole reproduction.
 * `X_TEST_SHARD_FAILED` was the `--worker` rerun's and went with it: registered, unthrown.
 */
export const failureOf = (
  code: number,
  files: number,
  plan: ReproduceOptions,
  failing: readonly string[] = [],
): Finding => {
  const first = failing[0];
  const more = failing.length > SHOWN_FAILING ? ` (+${failing.length - SHOWN_FAILING} more)` : '';
  const named =
    first === undefined ? '' : `; failing: ${failing.slice(0, SHOWN_FAILING).join(', ')}${more}`;
  return {
    code: 'X_TEST_FAILED',
    cause: `${plan.type ?? 'test'} run exited ${code} across ${plan.workers} worker(s) (${files} file(s))${named}`,
    fix: reproduceFor(first === undefined ? plan : narrowedTo(plan, first)),
    docs: errorDocsUrl('X_TEST_FAILED'),
  };
};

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
  const envOverrides: Record<string, string | undefined> = {
    ...testEnvOverrides(options.root, options.env ?? Bun.env),
    // Only an isolated run: the preload clears `Bun.plugin` handlers after each file, which in a
    // shared global would leave the next `.tsx` compiling with Bun's classic factory.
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
    const launch =
      pass.type === 'e2e' && (await drivesBrowser(isAppRoot(options.root), options.env ?? Bun.env));
    const passRun = (command: readonly string[]): E2eRun =>
      launch
        ? appE2eRun({ root: options.root, command, env: envOverrides })
        : { command, env: envOverrides };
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
    const narrowed = reached < pass.workers;
    const label = narrowed
      ? msg('cli.test.narrowed', { peak: reached, planned: pass.workers })
      : `${pass.workers} worker(s)`;
    steps.push({
      name: `${pass.type === undefined ? label : `${pass.type} · ${label}`} · ${files.length} files${
        result.processes > 1 ? msg('cli.test.batches', { batches: result.processes }) : ''
      }`,
      ok: result.ok,
      durationMs: result.durationMs,
      // `output.ts` documents this field as absent for a NON-test step, so omitting it here made
      // `renderJson` describe the test step as one — recoverable only by parsing `name`.
      workers: reached,
      findings: result.ok
        ? []
        : [failureOf(result.code, files.length, plan, failingFiles(result.output, files))],
      output: result.output,
    });
    spent.push({
      ...(pass.type === undefined ? {} : { type: pass.type }),
      files: files.length,
      workers: pass.workers,
      ...(narrowed ? { peakWorkers: reached } : {}),
      ...(result.processes > 1 ? { batches: result.processes } : {}),
      ok: result.ok,
      exitCode: result.code,
      reproduce: reproduceFor(plan),
    });
    ok = ok && result.ok;
    if (exitCode === 0) exitCode = result.code;
    results.push(...result.results);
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
    const finding = allSkippedFinding({
      ...(options.type === undefined ? {} : { type: options.type }),
      skipped: counts.skipped,
      files: options.files.map((file) => file.path),
      env: childEnv(options.env ?? Bun.env, envOverrides),
      rerun: reproduceWords(plan),
    });
    timedSteps = timedSteps.map((step) => ({
      ...step,
      ok: false,
      findings: [...step.findings, finding],
    }));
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
  return {
    ok,
    command: 'test',
    summary: skippedOnly
      ? msg('cli.test.allSkipped', { label: type ?? 'test', skipped: counts.skipped })
      : ok
        ? msg(type === undefined ? 'cli.test.pass' : 'cli.test.type.pass', {
            ...typeParam,
            files: fileCount,
            workers: Math.min(peak, workers),
            ms: durationMs,
          })
        : msg(type === undefined ? 'cli.test.fail' : 'cli.test.type.fail', {
            ...typeParam,
            failed: steps.filter((step) => !step.ok).length,
            workers,
          }),
    steps: timedSteps,
    ...(sample === undefined
      ? {}
      : { lines: [msg('cli.test.sampled', { ...sample, type: type ?? 'all' })] }),
    data,
    exitCode: ok ? 0 : 1,
  };
}
