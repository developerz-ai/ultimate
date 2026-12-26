// A step owns its deadline. Files the stop interrupted are reproduction leads, never a failure
// location; only independently reported test failures get one, and a worker that crashed on its
// own before the stop is not relabelled as the gate's.

import { errorDocsUrl, renderFixShellArg } from '@ultimat3/core';
import { plainBunOutput, testFileHeader } from './bun-output';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';
import type { InFlightRun, StepExpiry, StepProgress } from './verify-deadline';
import { clipTail, isBunTest, OUTPUT_TAIL_CHARS, testFailures } from './verify-failed-runs';
import type { FileOutcome } from './verify-file-outcomes';
import { fileOutcomes, fileTallyLine } from './verify-file-outcomes';
import { redactedArgv, redactedText } from './verify-stalled-redact';
import type { VerifyStepName } from './verify-step';
import type { StepDeadline } from './verify-step-deadline';
import { STEP_TIMEOUT_FIELD } from './verify-step-deadline';
import { isParallelTest } from './verify-timeout-junit';
import { workerStopPath } from './verify-worker-stops';

/**
 * One `bun test` the step was waiting on, read against what it printed as it was stopped. A `type`,
 * like the meta that carries it: an interface is not assignable to `Finding.meta`'s JSON record.
 */
export type StalledRun = {
  /** The argv without its file list: `bun test --parallel=3`. */
  readonly command: string;
  /** Files the run was handed by name; 0 for a serial run that selects by filter. */
  readonly files: number;
  /** `--parallel`'s width, and 1 for a serial run. */
  readonly workers: number;
  /** The files still running when the step was stopped, as bun named them: the lead to a hang. */
  readonly stuck: readonly string[];
  /**
   * In a finding's meta only: the files a `--parallel` run's workers held when the gate's own kill
   * stopped them (or any run's, when the step outgrew its deadline), moved out of `stuck` — an
   * interruption, never a failure location (#1416). A serial run's last header stays in `stuck`.
   */
  readonly interrupted?: readonly string[];
  /** How long it had been running when it was stopped. */
  readonly runningMs?: number;
};

/** `X_VERIFY_STEP_TIMEOUT`'s `meta`. A `type`: an interface is not assignable to `Finding.meta`. */
export type StepTimeoutMeta = {
  readonly step: string;
  /** The deadline the step ran under. */
  readonly deadlineMs: number;
  /** The number written for it — the one `stepTimeoutMs` in `x.verify.json` replaces. */
  readonly declaredMs: number;
  /** Set when `declaredMs` was stretched to this machine (`verify-pace.ts`). */
  readonly pace?: number;
  /** Set when the stretched number passed the longest timer that fires, and was cut to it. */
  readonly capped?: true;
  /** Set when the run had less time left than the step: all it was given (`VerifyContext.withinMs`). */
  readonly within?: number;
  readonly killed: readonly { readonly pid: number; readonly command: string }[];
  readonly inFlight: readonly StalledRun[];
  /** The runs that had finished before the deadline — the step's progress. */
  readonly finished: StepProgress;
  /** Per-file state of a `bun test` step stopped at its deadline; absent for a non-test step. */
  readonly fileOutcomes?: readonly FileOutcome[];
  readonly fileInventoryComplete?: boolean;
  /** The `.x/` file holding the whole output of the stopped step, when one could be written. */
  readonly outputFile?: string;
};

const PARALLEL = '--parallel=';

/**
 * The lines of a run that are the gate's own worker stops: for each file the guard confirmed it
 * stopped (`InFlightRun.gateStops`), the LAST worker-stop line naming it. Every other
 * `worker crashed: SIGKILL` line — an OOM kill, a test killing its own worker — is the run's own
 * crash: kept as printed, and named neither interrupted nor stuck.
 */
const gateStopLines = (lines: readonly string[], stops: readonly string[] = []): Set<number> => {
  const found = new Set<number>();
  const pending = new Set(stops);
  // One pass from the end: each path's last line, however wide the batch.
  for (let at = lines.length - 1; at >= 0 && pending.size > 0; at -= 1) {
    const path = workerStopPath(lines[at] ?? '');
    if (path !== undefined && pending.delete(path)) found.add(at);
  }
  return found;
};

const bare = (path: string): string => (path.startsWith('./') ? path.slice(2) : path);

/**
 * A test file as one `bun test` argv word that names THAT file: bun reads a bare relative path as
 * a substring filter, which at a monorepo root also runs every file whose path merely contains it.
 */
const ROOTED = /^(?:\.{1,2}\/|\/|[A-Za-z]:[\\/])/;
const asPath = (path: string): string => (ROOTED.test(path) ? path : `./${path}`);

/** One quoted argv word per file: both stopped-step findings' `bun test` line is built from it. */
export const testFileArg = (path: string): string => quoteArg(asPath(path));

/**
 * A parallel run names the files the stop interrupted itself, one crash line per killed worker. A
 * serial run has no worker to kill: it prints a file's header when the file STARTS, so the one it
 * was in is the last
 * one printed — unless a `(fail)` follows it, which is also all a failures-only reporter ever
 * prints, and then nothing is claimed.
 */
export function stalledRun(run: InFlightRun): StalledRun | undefined {
  const [program, verb, ...rest] = run.command;
  if (program !== 'bun' || verb !== 'test' || run.output === undefined) return undefined;
  const lines = plainBunOutput(run.output)
    .split('\n')
    .map((line) => line.trimEnd());
  const width = rest.find((arg) => arg.startsWith(PARALLEL));
  const flags = rest.filter((arg) => arg.startsWith('--') && !arg.startsWith('--timings'));
  const command = ['bun', 'test', ...flags].join(' ');
  const age = run.runningMs === undefined ? {} : { runningMs: run.runningMs };
  if (!isParallelTest(run.command)) {
    const last = lines.findLastIndex((line) => testFileHeader(line) !== undefined);
    const started = last < 0 ? undefined : testFileHeader(lines[last] ?? '');
    const failed = lines.slice(last + 1).some((line) => line.startsWith('(fail)'));
    return {
      command,
      // A coverage slice names its files; a serial suite selects by a filter that is not a path.
      files: rest.filter((arg) => TEST_FILE.test(arg)).length,
      workers: 1,
      stuck: started === undefined || failed ? [] : [started],
      ...age,
    };
  }
  const files = rest.filter((arg) => !arg.startsWith('--'));
  const stops = [...gateStopLines(lines, run.gateStops)].sort((x, y) => x - y);
  const crashed =
    run.report?.filter((file) => file.status === 'interrupted').map((file) => file.path) ??
    stops.flatMap((at) => {
      const path = workerStopPath(lines[at] ?? '');
      return path === undefined ? [] : [files.find((file) => bare(file) === bare(path)) ?? path];
    });
  return {
    command,
    files: files.length,
    workers: Math.max(1, Number(width?.slice(PARALLEL.length)) || 1),
    stuck: [...new Set(crashed)],
    ...age,
  };
}

const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

/**
 * A batched step that had finished runs, none of those still in flight older than twice the
 * slowest that finished, was making progress when its deadline passed: it outgrew the deadline
 * at this width, and the files bun names as crashed are the ones the gate's own kill interrupted —
 * a killed `--parallel` worker always crashes holding one, so reading that as a hang blamed them
 * on every slow run (#1416). Anything older than that is read as the hang it may be.
 */
const PROGRESS_SLACK = 2;

export function outgrewDeadline(expiry: StepExpiry): boolean {
  const finished = expiry.finished;
  if (finished === undefined || finished.runs === 0) return false;
  const bound = finished.slowestMs * PROGRESS_SLACK;
  return expiry.inFlight.every((run) => run.runningMs !== undefined && run.runningMs <= bound);
}

const seconds = (ms: number): string => String(Math.round(ms / 1000));

const oldest = (expiry: StepExpiry): number =>
  Math.max(0, ...expiry.inFlight.map((run) => run.runningMs ?? 0));

/** How many paths a `cause:` spells out — the rest are in `meta`. */
const NAMED_IN_CAUSE = 5;

/** The share of the output tail the red runs keep when the stopped ones printed too. */
const SETTLED_SHARE = OUTPUT_TAIL_CHARS / 2;

/** A run's output with each of the gate's own worker stops said as one — and nothing else. */
const stoppedOutput = (run: InFlightRun): string => {
  const text = run.output ?? '';
  if (!isParallelTest(run.command)) return text;
  const lines = text.split('\n');
  const stops = gateStopLines(lines, run.gateStops);
  return lines
    .map((line, at) =>
      stops.has(at) ? `interrupted worker (SIGKILL): ${workerStopPath(line) ?? ''}` : line,
    )
    .join('\n');
};

/**
 * The step's output: the tail of what its red runs printed before the deadline, then the tail of
 * what the stopped runs printed — one budget, of which the red ones keep at least half whenever
 * both printed, so a chatty stopped run cannot push an earlier failure's assertion out.
 */
export function stalledOutput(expiry: StepExpiry): string | undefined {
  const settled = expiry.failed?.output ?? '';
  const stopped = expiry.inFlight
    .map(stoppedOutput)
    .filter((text) => text !== '')
    .join('\n');
  if (settled === '' && stopped === '') return undefined;
  if (stopped === '') return clipTail(settled, OUTPUT_TAIL_CHARS);
  if (settled === '') return clipTail(stopped, OUTPUT_TAIL_CHARS);
  const kept = Math.min(
    settled.length,
    Math.max(SETTLED_SHARE, OUTPUT_TAIL_CHARS - stopped.length),
  );
  return `${clipTail(settled, kept)}\n${clipTail(stopped, OUTPUT_TAIL_CHARS - kept)}`;
}

const inFlightClause = (runs: readonly StalledRun[], expiry: StepExpiry): string => {
  if (outgrewDeadline(expiry)) {
    const finished = expiry.finished as StepProgress;
    const cut = runs.reduce((sum, run) => sum + run.stuck.length, 0);
    // Only that the stop cut them: a file may have printed a `(fail)` first, and that verdict is
    // `X_TEST_FAILED`'s to give.
    const interrupted = cut === 0 ? '' : `; the stop interrupted ${String(cut)} file(s)`;
    return `; it was not hung: ${String(finished.runs)} run(s) it started had finished (the slowest in ${seconds(finished.slowestMs)} s) and the longest still running had been going ${seconds(oldest(expiry))} s — the step needs longer than its deadline at this width${interrupted}`;
  }
  const files = runs.flatMap((run) => run.stuck);
  const named = runs.find((run) => run.stuck.length > 0);
  if (named !== undefined) {
    const shown = files.slice(0, NAMED_IN_CAUSE).join(', ');
    const more = files.length > NAMED_IN_CAUSE ? `, +${String(files.length - NAMED_IN_CAUSE)}` : '';
    return `; still running when it was stopped: ${shown}${more} (${named.command})`;
  }
  const waiting = expiry.inFlight[0];
  if (waiting === undefined) return '';
  return runs[0] === undefined
    ? `; it was waiting on: ${redactedArgv(waiting.command.slice(0, 4))}`
    : `; its running "${runs[0].command}" named no file still in flight, so the run itself did not exit${waiting.runningMs === undefined ? '' : ` after ${seconds(waiting.runningMs)} s`}`;
};

/**
 * Said only when the deadline is not the number written: a reader comparing it with the declared
 * one asks. The declared number is carried, never divided back out of a capped one.
 */
const pacedClause = (deadline: StepDeadline): string => {
  const paced =
    deadline.pace === undefined ? '' : ` at this machine's pace, ×${String(deadline.pace)}`;
  const cut =
    deadline.within !== undefined
      ? `, cut to what was left of the ${String(deadline.within)} ms this run has`
      : deadline.capped === true
        ? ', cut to the longest timer that fires'
        : '';
  return paced === '' && cut === ''
    ? ''
    : ` (the declared ${String(deadline.declaredMs)} ms${paced}${cut})`;
};

/**
 * A step that ran past its deadline, on that step's own line. `command` is the gate as it was
 * invoked here (`x verify`, or `bun run verify` at the framework root). An incomplete census
 * cannot justify reproducing only the interrupted files.
 */
export const stepTimeoutFinding = (
  step: VerifyStepName,
  deadline: StepDeadline,
  expiry: StepExpiry,
  command: string,
  outputFile?: string,
): Finding => {
  const ms = deadline.ms;
  const runs = expiry.inFlight.flatMap((run) => stalledRun(run) ?? []);
  const outgrew = outgrewDeadline(expiry);
  const tally = fileOutcomes(expiry);
  const rerun = `${command} --only ${step} --json`;
  const wider = `${command} --only ${step} --workers <n> --json`;
  // A step the run's own end stopped gets no longer by a larger number of its own.
  const longer =
    deadline.within === undefined
      ? `if it legitimately needs longer, edit x.verify.json — add "${STEP_TIMEOUT_FIELD}": { "${step}": <milliseconds> }`
      : 'if it legitimately needs longer, split it over more --shard parts';
  const rerunFix = (): string => {
    if (outgrew)
      return deadline.within === undefined
        ? `${wider}   # it outgrew its deadline at this width, so run it wider; or raise the deadline in x.verify.json — add "${STEP_TIMEOUT_FIELD}": { "${step}": <milliseconds> } above the declared ${String(deadline.declaredMs)} (a number at pace 1, stretched to this machine like the declared ones)`
        : `${wider}   # it outgrew the time this run has at this width, so run it wider; ${longer}`;
    if (tally?.complete && !tally.independentFailure && tally.failed === 0) {
      const pending = tally.files.filter((file) => file.status !== 'finished');
      if (pending.length > 0) {
        const list = pending.map((file) => testFileArg(file.path)).join(' ');
        const onlyInterrupted = pending.length === tally.interrupted;
        const why = onlyInterrupted ? 'what had not finished, alone' : 'no verdict before the stop';
        return `bun test ${list}   # ${why}; the whole step: ${rerun}; ${longer}`;
      }
    }
    return `${rerun}   # reproduce it alone; ${longer}`;
  };
  const meta: StepTimeoutMeta = {
    step,
    deadlineMs: ms,
    declaredMs: deadline.declaredMs,
    ...(deadline.pace === undefined ? {} : { pace: deadline.pace }),
    ...(deadline.capped === undefined ? {} : { capped: deadline.capped }),
    ...(deadline.within === undefined ? {} : { within: deadline.within }),
    // A child's argv, cut of credentials before a published finding repeats it.
    killed: expiry.killed.map((one) => ({ pid: one.pid, command: redactedText(one.command) })),
    // A parallel run's files are confirmed worker stops; a serial run's header is only a lead.
    inFlight: runs.map((run) =>
      outgrew || /(?:^| )--parallel(?:[= ]|$)/.test(run.command)
        ? { ...run, stuck: [], interrupted: run.stuck }
        : run,
    ),
    finished: expiry.finished ?? { runs: 0, slowestMs: 0 },
    ...(tally === undefined
      ? {}
      : { fileOutcomes: tally.files, fileInventoryComplete: tally.complete }),
    ...(outputFile === undefined ? {} : { outputFile }),
  };
  const cause =
    `step "${step}" did not finish within its ${String(ms)} ms deadline${pacedClause(deadline)}, so it was stopped and ${String(expiry.killed.length)} process(es) it had started were killed${inFlightClause(runs, expiry)}` +
    (tally === undefined ? '' : `; ${fileTallyLine(tally)}`) +
    (outputFile === undefined ? '' : `; full output: ${outputFile}`);
  return {
    code: 'X_VERIFY_STEP_TIMEOUT',
    cause,
    fix: rerunFix(),
    docs: errorDocsUrl('X_VERIFY_STEP_TIMEOUT'),
    meta,
  };
};

/**
 * The tests that failed ON THEIR OWN before the deadline: bun's `(fail)` lines in what the red
 * `bun test` runs and the killed ones printed — the red runs' tallied as they settled
 * (`verify-failed-runs.ts`), the killed ones' read here. A killed worker's file prints
 * `✗ … (worker crashed)`, never `(fail)`, so nothing the stop interrupted is counted here.
 * `X_TEST_FAILED` beside the timeout: the verdict the step would have given, which the deadline's
 * must not hide.
 */
export function failedBeforeDeadline(
  step: VerifyStepName,
  expiry: StepExpiry,
  command: string,
  /** What stopped the step, as the cause says it: the deadline, or the idle limit. */
  stoppedBy = 'its deadline',
): Finding | undefined {
  const tally = testFailures(expiry.failed);
  for (const run of expiry.inFlight) {
    if (run.output !== undefined && isBunTest(run.command)) tally.scan(run.output);
  }
  const observed = tally.read();
  // A quiet reporter can omit assertions; a completed red suite is independent evidence.
  // The synthetic interrupted/queued/crashed cases are not failed test verdicts.
  const red =
    observed.count === 0
      ? (fileOutcomes(expiry)?.files.flatMap((file) =>
          file.status === 'finished' && file.verdict === 'failed' ? [file.path] : [],
        ) ?? [])
      : [];
  const { lines } = observed;
  const files = [...new Set([...observed.files, ...red])];
  const count = Math.max(observed.count, files.length);
  if (count === 0) return undefined;
  const first = files[0];
  const shown = files.slice(0, NAMED_IN_CAUSE).join(', ');
  const more = files.length > NAMED_IN_CAUSE ? `, +${String(files.length - NAMED_IN_CAUSE)}` : '';
  return {
    code: 'X_TEST_FAILED',
    cause: `step "${step}" had ${String(count)} failing test(s) before ${stoppedBy} stopped it${first === undefined ? '' : `: ${shown}${more}`}`,
    fix:
      first === undefined
        ? `${command} --only ${step} --json`
        : `${ROOTED.test(first) ? 'bun test ' : 'bun test ./'}${renderFixShellArg(first, '<the first failing file>')}   # the first failing file, alone; the whole step: ${command} --only ${step} --json`,
    docs: errorDocsUrl('X_TEST_FAILED'),
    ...(first === undefined ? {} : { at: first }),
    meta: { step, count, failed: lines, files },
  };
}
