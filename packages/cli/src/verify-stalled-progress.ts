// What a stopped step's finding says of its files: one line of counts, and the `fix:` they allow. The
// command that runs the interrupted file alone closes the gap only when every other file had finished
// without a failure, so it is offered as that only then.

import { REDACTED } from '@ultimat3/core';
import { quoteArg } from './shell-quote';
import type { FileOutcome } from './verify-stalled-files';
import type { KeptOutput } from './verify-stalled-output';
import { STOPPED_OUTPUT_DIR } from './verify-stalled-output';
import { redactedText } from './verify-stalled-redact';

/** The step's files added up. A `type`: it rides in `Finding.meta`. */
export type FileCounts = {
  readonly total: number;
  readonly finished: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  /** Finished with no test printed. */
  readonly none: number;
  readonly interrupted: number;
  readonly neverStarted: number;
  readonly unknown: number;
};

export function countFiles(files: readonly FileOutcome[]): FileCounts {
  const status = (one: FileOutcome['status']): number =>
    files.filter((file) => file.status === one).length;
  // Of the finished ones: a file cut after a test in it had failed is counted as interrupted.
  const verdict = (one: FileOutcome['verdict']): number =>
    files.filter((file) => file.status === 'finished' && file.verdict === one).length;
  return {
    total: files.length,
    finished: status('finished'),
    passed: verdict('passed'),
    failed: verdict('failed'),
    skipped: verdict('skipped'),
    none: verdict('none'),
    interrupted: status('interrupted'),
    neverStarted: status('never_started'),
    unknown: status('unknown'),
  };
}

/**
 * A test file's path as a finding may show it: cut where a secret this process knows by its value is
 * in it, and else as it is. A rule that goes by the words around a value alone (`Basic …`) reads no path.
 */
export function shownPath(path: string): string {
  const shown = redactedText(path);
  return shown === redactedText(path, {}) ? path : shown;
}

/** How many paths a `cause:` spells out; the rest are in `meta`. */
export const NAMED_IN_CAUSE = 5;

/** The first few paths in a line, the rest counted. */
export const named = (paths: readonly string[]): string => {
  const more = paths.length - NAMED_IN_CAUSE;
  return `${paths.slice(0, NAMED_IN_CAUSE).join(', ')}${more > 0 ? `, +${String(more)}` : ''}`;
};

const failedOf = (files: readonly FileOutcome[]): readonly string[] =>
  files.flatMap((file) =>
    file.status === 'finished' && file.verdict === 'failed' ? [file.path] : [],
  );

/** `31 of 32 files had finished: 30 passed, 0 failed, 1 skipped; 1 interrupted, 0 never started`. */
function progressClause(files: readonly FileOutcome[]): string {
  const count = countFiles(files);
  const failed = failedOf(files);
  const which = failed.length === 0 ? '' : ` (${named(failed)})`;
  const none = count.none === 0 ? '' : `, ${String(count.none)} with no test`;
  const unknown =
    count.unknown === 0 ? '' : `, ${String(count.unknown)} the run did not say the end of`;
  return `; ${String(count.finished)} of ${String(count.total)} file(s) had finished: ${String(count.passed)} passed, ${String(count.failed)} failed${which}, ${String(count.skipped)} skipped${none}; ${String(count.interrupted)} interrupted, ${String(count.neverStarted)} never started${unknown}`;
}

/** What a stopped step's `meta` says of its files and its output. Absent: no suite, no output. */
export type StoppedFacts = {
  /** Every file the step was to run, and how far it got. */
  readonly fileOutcomes?: readonly FileOutcome[];
  /** `fileOutcomes` added up. */
  readonly fileCounts?: FileCounts;
  /** Whether `fileOutcomes` is the whole suite. False: it could not be listed, or a run was handed more. */
  readonly fileInventoryComplete?: boolean;
  /** The file with what the step printed, relative to its root: the middle of it only up to a size. */
  readonly outputFile?: string;
};

/** The last line a step's children printed. No `line`: it is known in part, and a part is not shown. */
export interface LastLine {
  readonly line?: string;
}

/** What `stopStep` found out about a stopped step, as its finding reads it. */
export interface StoppedReport {
  /** Absent when they had printed nothing. */
  readonly last?: LastLine;
  /** Each path as it may be shown (`shownPath`). */
  readonly files?: readonly FileOutcome[];
  /** `files` may not be all of the suite. */
  readonly partial?: boolean;
  readonly output?: KeptOutput;
}

export const stoppedFacts = ({ files, partial, output }: StoppedReport): StoppedFacts => ({
  ...(files === undefined
    ? {}
    : {
        fileOutcomes: files,
        fileCounts: countFiles(files),
        fileInventoryComplete: partial !== true,
      }),
  ...(output === undefined || !('path' in output) ? {} : { outputFile: output.path }),
});

/** The end of a stopped step's `cause:`: how far its files got, and where all it printed is. */
export const stoppedClause = ({ files, output }: StoppedReport): string => {
  const kept =
    output === undefined
      ? ''
      : 'path' in output
        ? `; ${output.clipped === true ? 'the start and the end of what' : 'everything'} it printed: ${output.path}`
        : `; what it printed could not be kept under ${STOPPED_OUTPUT_DIR}: ${output.notKept}`;
  return `${files === undefined ? '' : progressClause(files)}${kept}`;
};

/** Past this many files a command that names each one is longer than the step it stands for. */
export const NAMED_IN_FIX = 10;

/**
 * A test file as one `bun test` argv word that names THAT file: bun reads a bare relative path as
 * a substring filter, which at a monorepo root also runs every file whose path merely contains it.
 */
const ROOTED = /^(?:\.{1,2}\/|\/|[A-Za-z]:[\\/])/;
export const isRooted = (path: string): boolean => ROOTED.test(path);

/** `bun test` over exactly these files. Each path is data from the disk: one quoted word apiece. */
export const aloneCommand = (paths: readonly string[]): string =>
  ['bun', 'test', ...paths.map((path) => quoteArg(isRooted(path) ? path : `./${path}`))].join(' ');

/**
 * The stopped step's `fix:`. `rerun` is the whole step's command, `longer` the advice on its limit,
 * `running` the files it was in, which a step without `files` (no suite, or none it could name) has
 * to go by alone.
 */
export function stoppedFix(input: {
  readonly files?: readonly FileOutcome[];
  readonly partial?: boolean;
  readonly running: readonly string[];
  readonly rerun: string;
  readonly longer: string;
}): string {
  const { files, rerun, longer } = input;
  // A name that was cut is no file to run, and the others without it are not all there is to run.
  const isCut = (path: string): boolean => path.includes(REDACTED);
  const running = input.running.some(isCut) ? [] : input.running;
  if (files === undefined) {
    return running.length > 0
      ? `${aloneCommand(running)}   # what had not finished, alone; the whole step: ${rerun}; ${longer}`
      : `${rerun}   # reproduce it alone; ${longer}`;
  }
  const open = files.filter((file) => file.status !== 'finished');
  const paths = open.map((file) => file.path);
  const failed = failedOf(files).length;
  const already = failed === 0 ? '' : `; ${String(failed)} other file(s) had failed`;
  if (open.length === 0) {
    return `${rerun}   # every file had finished and the run did not exit${already}; ${longer}`;
  }
  if (input.partial === true) {
    return `${rerun}   # not every file of the step is known, so the whole step${already}; ${longer}`;
  }
  if (paths.some(isCut)) {
    return `${rerun}   # ${String(open.length)} of ${String(files.length)} file(s) have no verdict and a name among them is cut, so the whole step${already}; ${longer}`;
  }
  if (failed === 0 && open.every((file) => file.status === 'interrupted')) {
    const rest =
      open.length === files.length ? '' : ': every other file had finished without a failure';
    return `${aloneCommand(paths)}   # what had not finished, alone${rest}; the whole step: ${rerun}; ${longer}`;
  }
  if (open.length < files.length && open.length <= NAMED_IN_FIX) {
    return `${aloneCommand(paths)}   # every file without a verdict${already}; the whole step: ${rerun}; ${longer}`;
  }
  const lead =
    running.length === 0 || running.length > NAMED_IN_FIX
      ? ''
      : `; what was running, alone: ${aloneCommand(running)}`;
  return `${rerun}   # ${String(open.length)} of ${String(files.length)} file(s) have no verdict, so the whole step${already}${lead}; ${longer}`;
}
