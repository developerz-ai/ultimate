// Stopping a step and reading what it had done: every child it started is recorded while it runs,
// and at the stop their output becomes the files' outcomes and the one file that keeps all of it.
// Both stops come through here, the deadline's and the idle limit's (`verify-stalled-idle.ts`), and
// so does all their output: read raw for how far each file got, shown only cut of credentials.

import type { TestType } from '@ultimat3/testing';
import { TEST_TYPES } from '@ultimat3/testing';
import type { ExecResult, OutputStream, Runner } from './exec';
import { execOutput } from './exec';
import type { InFlightRun, StepGuard } from './verify-deadline';
import { raceDeadline } from './verify-deadline';
import { clipTail, isBunTest } from './verify-failed-runs';
import type { StoppedExpiry, StoppedRun } from './verify-stalled';
import { stoppedOutput } from './verify-stalled';
import type { TestRunOutput } from './verify-stalled-files';
import { fileOutcomes } from './verify-stalled-files';
import type { PrintedRun } from './verify-stalled-output';
import { writeStoppedOutput } from './verify-stalled-output';
import type { LastLine, StoppedReport } from './verify-stalled-progress';
import { shownPath } from './verify-stalled-progress';
import { redactedRun, redactedText } from './verify-stalled-redact';
import type { VerifyStepName } from './verify-step';
import type { FileSelecting } from './verify-tests';
import { stepTestFiles } from './verify-tests';

interface RecordedRun {
  readonly command: readonly string[];
  /** As it was printed. Absent while it runs, and for good when it never settled. */
  readonly result?: ExecResult;
}

export interface RunRecord {
  /** The runner it was made over, each call recorded. */
  readonly runner: Runner;
  /** Every child so far, in the order they were started. */
  read(): readonly RecordedRun[];
  /**
   * The last line printed so far, absent when none was. A function, to be called once the children
   * are gone: a line is cut of credentials in the whole output it is from, which is not here before.
   */
  last(): (() => LastLine) | undefined;
}

/** The longest last line a finding repeats. */
const LAST_LINE_CHARS = 2_000;

/** The guard forgets a run that settled green; its verdicts are half of what a stop has to tell. */
export function recordRuns(runner: Runner): RunRecord {
  interface Run {
    readonly command: readonly string[];
    readonly printed: Record<OutputStream, number>;
    result?: ExecResult;
  }
  const runs: Run[] = [];
  /** Where the last text any child printed ends: in which run's which stream, and how far in. */
  let spoke: { readonly run: Run; readonly stream: OutputStream; readonly end: number } | undefined;
  return {
    runner: async (command, options) => {
      const run: Run = { command, printed: { stdout: 0, stderr: 0 } };
      runs.push(run);
      const result = await runner(command, {
        ...options,
        onOutput: (stream, text) => {
          run.printed[stream] += text.length;
          if (text.trim() !== '') spoke = { run, stream, end: run.printed[stream] };
          options.onOutput?.(stream, text);
        },
      });
      run.result = result;
      return result;
    },
    read: () => runs.map(({ command, result }) => ({ command, ...(result && { result }) })),
    last: () => {
      if (spoke === undefined) return undefined;
      const { run, stream, end } = spoke;
      return () => {
        if (run.result === undefined) return {};
        const at = run.result[stream].slice(0, end).trimEnd().split('\n').length - 1;
        const line = redactedRun(run.result)[stream].split('\n')[at];
        return line === undefined ? {} : { line: clipTail(line.trim(), LAST_LINE_CHARS) };
      };
    },
  };
}

/** Bun reports on stderr; what a test logs is stdout, and no line there is bun's own. */
const reportedBy = (result: ExecResult): string =>
  result.stderr.trim() === '' ? result.stdout : result.stderr;

const secondsOf = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

const settledRun = (command: readonly string[], result: ExecResult) => ({
  test: { command, text: reportedBy(result) },
  printed: {
    command,
    ended: `exit ${String(result.code)} after ${secondsOf(result.durationMs)}`,
    text: execOutput(redactedRun(result)),
  },
});

/** A run the guard answered for, with what may be shown of it. */
const shownRun = (run: InFlightRun, result?: ExecResult): StoppedRun => {
  if (run.output === undefined) return run;
  return result === undefined
    ? { ...run, shown: redactedText(run.output) }
    : { ...run, shown: execOutput(redactedRun(result)), reported: reportedBy(result) };
};

const cutRun = (run: StoppedRun) => {
  const { command, gateStops, unnamedStops, reported, output } = run;
  const text = reported ?? output;
  return {
    test: {
      command,
      stopped: true,
      ...(text === undefined ? {} : { text }),
      ...(gateStops === undefined ? {} : { gateStops }),
      ...(unnamedStops === undefined ? {} : { unnamedStops }),
    },
    printed: {
      command,
      ended: `stopped${run.runningMs === undefined ? '' : ` after ${secondsOf(run.runningMs)}`}`,
      text: stoppedOutput(run),
    },
  };
};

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
  for (const [index, { command, result }] of atStop.entries()) {
    const now = result ?? after[index]?.result;
    const at = result === undefined ? waiting.findIndex((run) => run.command === command) : -1;
    const [run] = at < 0 ? [] : waiting.splice(at, 1);
    if (run === undefined) {
      if (now !== undefined) runs.push(settledRun(command, now));
      continue;
    }
    // Without `output` the run never settled for the guard, and a later answer is not whole either.
    const shown = shownRun(run, now);
    cut.push(shown);
    runs.push(cutRun(shown));
  }
  // The guard's own list stays whole, whatever it was handed past the record.
  const expiry = { ...expired, inFlight: [...cut, ...waiting.map((run) => shownRun(run))] };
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
      ...(output === undefined ? {} : { output }),
    },
  };
}
