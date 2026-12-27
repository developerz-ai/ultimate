// Stopping a step and reading what it had done: every child it started is recorded while it runs,
// and at the stop their output becomes the files' outcomes and the one file that keeps all of it.
// Both stops come through here, the deadline's and the idle limit's (`verify-stalled-idle.ts`), and
// so does all their output: read raw for how far each file got, shown only cut of credentials.

// why: Bun ships no path-relative primitive.
import { resolve } from 'node:path';
import type { TestType } from '@ultimat3/testing';
import { TEST_TYPES } from '@ultimat3/testing';
import type { ExecResult, OutputStream, Runner } from './exec';
import { execOutput } from './exec';
import { posixRelative } from './posix-path';
import { normalPath } from './test-verdict';
import type { InFlightRun, StepGuard } from './verify-deadline';
import { raceDeadline } from './verify-deadline';
import type { RedRun } from './verify-failed-runs';
import { clipTail, failedRuns, isBunTest, reportedBy, testFailures } from './verify-failed-runs';
import type { StoppedExpiry, StoppedRun } from './verify-stalled';
import { stoppedOutput } from './verify-stalled';
import type { TestRunOutput } from './verify-stalled-files';
import { fileOutcomes, runOutcomes } from './verify-stalled-files';
import type { PrintedRun } from './verify-stalled-output';
import { writeStoppedOutput } from './verify-stalled-output';
import type { LastLine, StoppedReport } from './verify-stalled-progress';
import { shownPath } from './verify-stalled-progress';
import { redactedOutput, redactedRun, redactedText } from './verify-stalled-redact';
import type { VerifyStepName } from './verify-step';
import type { FileSelecting } from './verify-tests';
import { stepTestFiles } from './verify-tests';

type Streams = Readonly<Record<OutputStream, string>>;

interface RecordedRun {
  readonly command: readonly string[];
  readonly cwd: string;
  /** As it was printed. Absent while it runs, and for good when it never settled or was rejected. */
  readonly result?: ExecResult;
  /** What it has printed so far, while there is no `result`. */
  readonly streamed?: Streams;
}

export interface RunRecord {
  /** The runner it was made over, each call recorded. */
  readonly runner: Runner;
  /** Every child so far, in the order they were started. */
  read(): readonly RecordedRun[];
  /**
   * The last line printed so far, absent when none was. A function, to be called once the children
   * are gone: a line is cut of credentials in the whole output it is from, which is not here before,
   * and what a child adds to the line until then is left out.
   */
  last(): (() => LastLine) | undefined;
}

/** The longest last line a finding repeats. */
const LAST_LINE_CHARS = 2_000;

/** What two texts begin with alike. */
function commonStart(one: string, other: string): string {
  let at = 0;
  while (at < one.length && one[at] === other[at]) at += 1;
  return one.slice(0, at);
}

/**
 * The line of `raw` that its first `end` characters end in, `shown` being all of `raw` cut. Where the
 * line went on after them, the part that both ways of cutting agree on: cut alone, the first half of a
 * credential is none, and the whole line says what was not printed yet.
 */
function lineUpTo(raw: string, shown: string, end: number): string {
  const before = raw.slice(0, end);
  const at = before.trimEnd().split('\n').length - 1;
  const line = shown.split('\n')[at] ?? '';
  const [added = ''] = raw.slice(end).split('\n', 1);
  if (added.trim() === '' || before.slice(before.trimEnd().length).includes('\n'))
    return line.trim();
  return commonStart(line, redactedText(before).split('\n')[at] ?? '').trim();
}

/** What a run that has not settled printed so far, as its result would have it. */
const soFar = (command: readonly string[], streamed?: Streams): ExecResult => {
  const { stdout = '', stderr = '' } = streamed ?? {};
  return { command, code: 1, ok: false, stdout, stderr, durationMs: 0 };
};

/** The guard forgets a run that settled green; its verdicts are half of what a stop has to tell. */
export function recordRuns(runner: Runner): RunRecord {
  interface Run {
    readonly command: readonly string[];
    readonly cwd: string;
    /** Dropped once there is a `result`, which has it whole. */
    streamed?: Record<OutputStream, string>;
    result?: ExecResult;
  }
  const runs: Run[] = [];
  /** Where the last text any child printed ends: in which run's which stream, and how far in. */
  let spoke: { readonly run: Run; readonly stream: OutputStream; readonly end: number } | undefined;
  return {
    runner: async (command, options) => {
      const streamed = { stdout: '', stderr: '' };
      const run: Run = { command, cwd: options.cwd, streamed };
      runs.push(run);
      const result = await runner(command, {
        ...options,
        onOutput: (stream, text) => {
          streamed[stream] += text;
          if (text.trim() !== '') spoke = { run, stream, end: streamed[stream].length };
          options.onOutput?.(stream, text);
        },
      });
      run.result = result;
      delete run.streamed;
      return result;
    },
    read: () =>
      runs.map(({ command, cwd, result, streamed }) => ({
        command,
        cwd,
        ...(result && { result }),
        ...(streamed && { streamed: { ...streamed } }),
      })),
    last: () => {
      if (spoke === undefined) return undefined;
      const { run, stream, end } = spoke;
      return () => {
        const { command, result, streamed } = run;
        const read = result ?? soFar(command, streamed);
        const shown = redactedRun(read, result === undefined);
        const line = lineUpTo(read[stream], shown[stream], end);
        return line === '' ? {} : { line: clipTail(line, LAST_LINE_CHARS) };
      };
    },
  };
}

const secondsOf = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** A run that was over before the stop, whether or not it had a result. */
const settledRun = ({ command, dir, result, part }: RedRun) => ({
  // Of a part nothing says how far it got.
  test: {
    command,
    ...(dir === undefined ? {} : { dir }),
    ...(part === true ? {} : { text: reportedBy(result) }),
  },
  printed: {
    command,
    ended:
      part === true
        ? 'gave no result: what could be read of it'
        : `exit ${String(result.code)} after ${secondsOf(result.durationMs)}`,
    text: execOutput(redactedRun(result, part)),
  },
});

/**
 * A run the stop cut, with what may be shown of it. One that never settled for the guard has what it
 * had streamed, and a credential may be cut in two at the end of that.
 */
const shownRun = (
  run: InFlightRun,
  { result, streamed }: Partial<RecordedRun> = {},
): StoppedRun => {
  if (run.output !== undefined) {
    return result === undefined
      ? { ...run, shown: redactedOutput(run.command, run.output) }
      : { ...run, shown: execOutput(redactedRun(result)), reported: reportedBy(result) };
  }
  const read = result ?? soFar(run.command, streamed);
  const output = execOutput(read);
  if (output === '') return run;
  const shown = execOutput(redactedRun(read, true));
  return { ...run, output, shown, reported: reportedBy(read), unended: true };
};

const cutRun = (run: StoppedRun) => {
  const { command, dir, gateStops, unnamedStops, reported, output, unended } = run;
  const text = unended === true ? undefined : (reported ?? output);
  return {
    test: {
      command,
      stopped: true,
      ...(dir === undefined ? {} : { dir }),
      ...(text === undefined ? {} : { text }),
      ...(gateStops === undefined ? {} : { gateStops }),
      ...(unnamedStops === undefined ? {} : { unnamedStops }),
    },
    printed: {
      command,
      ended: `stopped${run.runningMs === undefined ? '' : ` after ${secondsOf(run.runningMs)}`}${unended === true ? ', and gave no result: what could be read of it' : ''}`,
      text: stoppedOutput(run),
    },
  };
};

/** Whether a red run says of any file that it failed: a preload that throws is no file's failure. */
function namesFailure({ command, result }: RedRun): boolean {
  const text = reportedBy(result);
  if (runOutcomes({ command, text }).some((file) => file.verdict === 'failed')) return true;
  const tally = testFailures();
  tally.scan(text, (line) => line, { command });
  return tally.read().files.length > 0;
}

/** The walk is cached from the step's own; the bound is for a step that was stopped inside it. */
const LISTING_MS = 5_000;

const isSuite = (step: string): step is TestType =>
  (TEST_TYPES as readonly string[]).includes(step);

/** The suite's files as they got on; nothing for a step that is none, or that can name none. */
async function outcomesOf(
  selecting: FileSelecting,
  step: VerifyStepName,
  runs: readonly TestRunOutput[],
): Promise<Pick<StoppedReport, 'files' | 'partial'>> {
  if (!isSuite(step)) return {};
  // A tree that cannot be listed leaves the files its runs were handed, which are named in each argv.
  const listed = await raceDeadline(stepTestFiles(selecting, step), LISTING_MS).catch(
    () => ({ timedOut: true }) as const,
  );
  const suite = listed.timedOut ? [] : listed.value;
  const files = fileOutcomes(
    suite,
    runs.filter((run) => isBunTest(run.command)),
  );
  if (files.length === 0) return {};
  return {
    files: files.map((file) => ({ ...file, path: shownPath(file.path) })),
    // Each file of the suite is in `files`: more of them are the runs' own, all of them where the
    // suite could not be listed.
    ...(files.length > suite.length ? { partial: true } : {}),
  };
}

export interface StoppedStep {
  readonly expiry: StoppedExpiry;
  readonly report: StoppedReport;
}

/** Kills what `guard` guards, then says how far the step got and keeps what it printed. */
export async function stopStep(input: {
  readonly selecting: FileSelecting;
  readonly step: VerifyStepName;
  readonly runId: string;
  readonly guard: Pick<StepGuard, 'expire'>;
  readonly record: RunRecord;
}): Promise<StoppedStep> {
  // Read first: the kill settles the rest, and a run it ended had not finished.
  const atStop = input.record.read();
  const last = input.record.last();
  const expired = await input.guard.expire();
  const after = input.record.read();
  const waiting = [...expired.inFlight];
  const cut: StoppedRun[] = [];
  const runs: { readonly test: TestRunOutput; readonly printed: PrintedRun }[] = [];
  const red: RedRun[] = [];
  for (const [index, { command, cwd, result }] of atStop.entries()) {
    const now = result ?? after[index]?.result;
    const dir = normalPath(posixRelative(resolve(input.selecting.root), resolve(cwd)));
    const at = result === undefined ? waiting.findIndex((run) => run.command === command) : -1;
    const [run] = at < 0 ? [] : waiting.splice(at, 1);
    if (run === undefined) {
      // In flight no more and with no result: its runner rejected, and what it streamed is all there is.
      const settled: RedRun =
        now === undefined
          ? { command, dir, result: soFar(command, after[index]?.streamed), part: true }
          : { command, dir, result: now };
      runs.push(settledRun(settled));
      if (!settled.result.ok) red.push(settled);
      continue;
    }
    const shown = { ...shownRun(run, after[index]), dir };
    cut.push(shown);
    runs.push(cutRun(shown));
  }
  const failed = failedRuns(red);
  const redRuns = red.filter((run) => isBunTest(run.command) && !namesFailure(run)).length;
  const lost = red.some((run) => run.part === true) || cut.some((run) => run.unended === true);
  // The guard's own list stays whole, whatever it was handed past the record.
  const expiry = {
    ...expired,
    inFlight: [...cut, ...waiting.map((run) => shownRun(run))],
    ...(failed === undefined ? {} : { failed }),
  };
  const outcomes = await outcomesOf(
    input.selecting,
    input.step,
    runs.map((run) => run.test),
  );
  const output = await writeStoppedOutput({
    root: input.selecting.root,
    step: input.step,
    runId: input.runId,
    runs: runs.map((run) => run.printed),
  });
  return {
    expiry,
    report: {
      ...(last === undefined ? {} : { last: last() }),
      ...outcomes,
      ...(redRuns === 0 ? {} : { redRuns }),
      ...(output === undefined ? {} : { output }),
      ...(lost ? { unended: true } : {}),
    },
  };
}
