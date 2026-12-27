// A step owns its deadline. Files the stop interrupted are reproduction leads, never a failure
// location; only independently reported test failures get one, and a worker that crashed on its
// own before the stop is not relabelled as the gate's.

import { errorDocsUrl, REDACTED, renderFixShellArg } from '@ultimat3/core';
import { plainBunOutput, testFileHeader } from './bun-output';
import type { Finding } from './output';
import { normalPath } from './test-verdict';
import type { InFlightRun, StepExpiry, StepProgress } from './verify-deadline';
import type { FailedRuns } from './verify-failed-runs';
import { clipTail, isBunTest, OUTPUT_TAIL_CHARS, testFailures } from './verify-failed-runs';
import {
  filesOfRun,
  fromRoot,
  gateStopLines,
  headersOf,
  isParallel,
  isSummary,
  namesEach,
  runOutcomes,
  widthOfRun,
} from './verify-stalled-files';
import { sectionsOf } from './verify-stalled-headers';
import type { StoppedFacts, StoppedReport } from './verify-stalled-progress';
import {
  isRooted,
  named,
  shownPath,
  stoppedClause,
  stoppedFacts,
  stoppedFix,
} from './verify-stalled-progress';
import { lineAsShown, redactedArgv, redactedOutput, withoutGap } from './verify-stalled-redact';
import type { VerifyStepName } from './verify-step';
import type { StepDeadline } from './verify-step-deadline';
import { STEP_TIMEOUT_FIELD } from './verify-step-deadline';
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
  /** `--parallel`'s width, and 1 for a serial run. Absent where the flag stated none. */
  readonly workers?: number;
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
} & StoppedFacts;

/**
 * A run the stop ended. `output` and `reported`, the stream bun reports on told apart from the tests'
 * own stdout, are raw: they are read for where the run was. `shown` is `output` cut of credentials,
 * line for line, and all that is repeated of it. An `unended` one never ended for its runner: `output`
 * is what it had streamed, which has failures to tell but not where the run was.
 */
export type StoppedRun = InFlightRun & {
  readonly reported?: string;
  readonly shown?: string;
  readonly unended?: boolean;
  /** `TestRunOutput.dir`. */
  readonly dir?: string;
};

export interface StoppedExpiry extends StepExpiry {
  readonly inFlight: readonly StoppedRun[];
  /**
   * The runs that had ended red before the stop: their own failures, which the step's verdict replaced
   * by the stop's would otherwise drop. Bounded, however many there were. Absent is none.
   */
  readonly failed?: FailedRuns;
}

const shownOf = (run: StoppedRun): string =>
  run.shown ?? redactedOutput(run.command, run.output ?? '');

/**
 * Which files a run was in, by `verify-stalled-files.ts`. A serial one that selects by a filter has no
 * list to read its output against: its last header is the file it was in, where it names each one.
 */
export function stalledRun(run: StoppedRun): StalledRun | undefined {
  const [program, verb, ...rest] = run.command;
  if (program !== 'bun' || verb !== 'test') return undefined;
  if (run.output === undefined || run.unended === true) return undefined;
  const flags = rest.filter((arg) => arg.startsWith('--') && !arg.startsWith('--timings'));
  const files = filesOfRun(run.command);
  const parallel = isParallel(run.command);
  const workers = parallel ? widthOfRun(run.command) : 1;
  return {
    command: redactedArgv(['bun', 'test', ...flags]),
    files: files.length,
    ...(workers === undefined ? {} : { workers }),
    stuck: files.length === 0 && !parallel ? lastHeader(run) : heldBy(run, files),
    ...(run.runningMs === undefined ? {} : { runningMs: run.runningMs }),
  };
}

function heldBy(run: StoppedRun, files: readonly string[]): readonly string[] {
  const { command, dir, gateStops, unnamedStops } = run;
  const held = runOutcomes({
    command,
    text: run.reported ?? run.output ?? '',
    stopped: true,
    ...(dir === undefined ? {} : { dir }),
    ...(gateStops === undefined ? {} : { gateStops }),
    ...(unnamedStops === undefined ? {} : { unnamedStops }),
  }).flatMap((file) => (file.status === 'interrupted' ? [file.path] : []));
  if (files.length === 0) return held.map(shownPath);
  const cut = new Set(held);
  // As the caller handed each in, so the `fix:` reruns the very argument the run was given.
  return files.flatMap((file) =>
    cut.has(fromRoot(normalPath(file), dir)) ? [shownPath(fromRoot(file, dir))] : [],
  );
}

/** By the name it is shown with: only the text says it. None behind a summary, which may be the run's. */
function lastHeader(run: StoppedRun): readonly string[] {
  const lines = plainBunOutput(run.reported ?? run.output ?? '')
    .split('\n')
    .map((line) => line.trimEnd());
  const read = headersOf(run.command, lines);
  const last = read.headers.at(-1);
  if (last === undefined || !namesEach(sectionsOf(lines, read))) return [];
  if (lines.slice(last.at).some(isSummary)) return [];
  const shown = lineAsShown(run.output ?? '', shownOf(run))(lines[last.at] ?? '');
  const path = testFileHeader(shown);
  return path === undefined ? [] : [shownPath(fromRoot(path, run.dir))];
}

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

/** The share of the output tail the red runs keep when the stopped ones printed too. */
const SETTLED_SHARE = OUTPUT_TAIL_CHARS / 2;

/** A run's output with each of the gate's own worker stops said as one — and nothing else. */
export const stoppedOutput = (run: StoppedRun): string => {
  const shown = shownOf(run);
  if (!isBunTest(run.command) || !isParallel(run.command)) return shown;
  // Found in the raw text, said in the shown one: the two have the same lines.
  const stops = new Set(gateStopLines((run.output ?? '').split('\n'), run.gateStops));
  return shown
    .split('\n')
    .map((line, at) => {
      const path = stops.has(at) ? workerStopPath(line) : undefined;
      return path === undefined ? line : `interrupted worker (SIGKILL): ${path}`;
    })
    .join('\n');
};

/**
 * The step's output: the tail of what its red runs printed before the deadline, then the tail of
 * what the stopped runs printed — one budget, of which the red ones keep at least half whenever
 * both printed, so a chatty stopped run cannot push an earlier failure's assertion out.
 */
export function stalledOutput(expiry: StoppedExpiry): string | undefined {
  const settled = expiry.failed?.output ?? '';
  const stopped = expiry.inFlight
    .map((run) => withoutGap(stoppedOutput(run)))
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
  const first = runs.find((run) => run.stuck.length > 0);
  if (first !== undefined) {
    return `; still running when it was stopped: ${named(runs.flatMap((run) => run.stuck))} (${first.command})`;
  }
  const waiting = expiry.inFlight[0];
  if (waiting === undefined) return '';
  return runs[0] === undefined
    ? `; it was waiting on: ${redactedArgv(waiting.command.slice(0, 4))}`
    : `; its running "${runs[0].command}" named no file still in flight${waiting.runningMs === undefined ? '' : ` after ${seconds(waiting.runningMs)} s`}`;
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
 * invoked here (`x verify`, or `bun run verify` at the framework root), so the fix runs where the
 * finding was raised. What it runs is decided by how far the files got (`stoppedFix`); the step's own
 * rerun and the `stepTimeoutMs` edit ride behind it.
 */
export const stepTimeoutFinding = (
  step: VerifyStepName,
  deadline: StepDeadline,
  expiry: StoppedExpiry,
  command: string,
  report: StoppedReport = {},
): Finding => {
  const ms = deadline.ms;
  const runs = expiry.inFlight.flatMap((run) => stalledRun(run) ?? []);
  const outgrew = outgrewDeadline(expiry);
  // Named only when the step made no progress: then what was in flight is the lead to a hang.
  const stuck = outgrew ? [] : runs.flatMap((run) => run.stuck);
  const rerun = `${command} --only ${step} --json`;
  // A step the run's own end stopped gets no longer by a larger number of its own.
  const longer =
    deadline.within === undefined
      ? `if it legitimately needs longer, edit x.verify.json — add "${STEP_TIMEOUT_FIELD}": { "${step}": <milliseconds> }`
      : 'if it legitimately needs longer, split it over more --shard parts';
  const meta: StepTimeoutMeta = {
    step,
    deadlineMs: ms,
    declaredMs: deadline.declaredMs,
    ...(deadline.pace === undefined ? {} : { pace: deadline.pace }),
    ...(deadline.capped === undefined ? {} : { capped: deadline.capped }),
    ...(deadline.within === undefined ? {} : { within: deadline.within }),
    killed: expiry.killed.map(({ pid, command: line }) => ({ pid, command: line })),
    // A parallel run's files are confirmed worker stops; a serial run's header is only a lead.
    inFlight: runs.map((run) =>
      outgrew || isParallel(run.command.split(' '))
        ? { ...run, stuck: [], interrupted: run.stuck }
        : run,
    ),
    finished: expiry.finished ?? { runs: 0, slowestMs: 0 },
    ...stoppedFacts(report),
  };
  const wider = `${command} --only ${step} --workers <n> --json`;
  return {
    code: 'X_VERIFY_STEP_TIMEOUT',
    cause: `step "${step}" did not finish within its ${String(ms)} ms deadline${pacedClause(deadline)}, so it was stopped and ${String(expiry.killed.length)} process(es) it had started were killed${inFlightClause(runs, expiry)}${stoppedClause(report)}`,
    fix: outgrew
      ? deadline.within === undefined
        ? `${wider}   # it outgrew its deadline at this width, so run it wider; or raise the deadline in x.verify.json — add "${STEP_TIMEOUT_FIELD}": { "${step}": <milliseconds> } above the declared ${String(deadline.declaredMs)} (a number at pace 1, stretched to this machine like the declared ones)`
        : `${wider}   # it outgrew the time this run has at this width, so run it wider; ${longer}`
      : stoppedFix({
          ...(report.files === undefined ? {} : { files: report.files }),
          ...(report.partial === undefined ? {} : { partial: report.partial }),
          ...(report.redRuns === undefined ? {} : { redRuns: report.redRuns }),
          running: stuck,
          rerun,
          longer,
        }),
    docs: errorDocsUrl('X_VERIFY_STEP_TIMEOUT'),
    meta,
  };
};

/**
 * The tests that failed ON THEIR OWN before the deadline: bun's `(fail)` lines in what the red
 * `bun test` runs and the killed ones printed — the red runs' tallied by `stopStep`
 * (`verify-failed-runs.ts`), the killed ones' read here. A killed worker's file prints
 * `✗ … (worker crashed)`, never `(fail)`, so nothing the stop interrupted is counted here.
 * `X_TEST_FAILED` beside the timeout: the verdict the step would have given, which the deadline's
 * must not hide.
 */
export function failedBeforeDeadline(
  step: VerifyStepName,
  expiry: StoppedExpiry,
  command: string,
  /** What stopped the step, as the cause says it: the deadline, or the idle limit. */
  stoppedBy = 'its deadline',
): Finding | undefined {
  const tally = testFailures(expiry.failed);
  for (const run of expiry.inFlight) {
    if (run.output === undefined || !isBunTest(run.command)) continue;
    tally.scan(run.reported ?? run.output, lineAsShown(run.output, shownOf(run)), run);
  }
  const { count, lines, files } = tally.read();
  if (count === 0) return undefined;
  // A name that was cut is no file to run.
  const first = files.find((file) => !file.includes(REDACTED));
  return {
    code: 'X_TEST_FAILED',
    cause: `step "${step}" had ${String(count)} failing test(s) before ${stoppedBy} stopped it${files.length === 0 ? '' : `: ${named(files)}`}`,
    fix:
      first === undefined
        ? `${command} --only ${step} --json`
        : `${isRooted(first) ? 'bun test ' : 'bun test ./'}${renderFixShellArg(first, '<the first failing file>')}   # the first failing file, alone; the whole step: ${command} --only ${step} --json`,
    docs: errorDocsUrl('X_TEST_FAILED'),
    ...(first === undefined ? {} : { at: first }),
    meta: { step, count, failed: lines, files },
  };
}
