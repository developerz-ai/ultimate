// How far a stopped step's `bun test` runs got, file by file: finished and with what verdict, cut by
// the stop, never started, or not told. A file has finished only by what bun printed of it itself, and
// what is not sure is `unknown`: the finding's `fix:` leaves out every file that finished here.

// why: Bun ships no path-join primitive.
import { posix } from 'node:path';
import { bunOutputOnce, isGroupEnd, testFileHeader } from './bun-output';
import { failingFiles, normalPath } from './test-verdict';
import type { Headers } from './verify-stalled-headers';
import {
  headersIn,
  markOf,
  parallelHeaders,
  sectionsOf,
  serialHeaders,
} from './verify-stalled-headers';
import { workerStopPath } from './verify-worker-stops';

/** One test file of a stopped step. A `type`: it rides in `Finding.meta`. */
export type FileOutcome = {
  /** Relative to the step's root, as the suite's discovery spells it. */
  readonly path: string;
  /**
   * As the step was stopped: `interrupted` was running, `never_started` had not been handed to a run,
   * or its serial run was in a file before it, and of an `unknown` one its run did not say.
   */
  readonly status: 'finished' | 'interrupted' | 'never_started' | 'unknown';
  /**
   * Of a finished file; `skipped` ran none of its tests and `none` printed no test. A file that did
   * not finish has one only when a test in it had failed.
   */
  readonly verdict?: 'passed' | 'failed' | 'skipped' | 'none';
};

/** One `bun test` a step started, as far as it can be read. */
export interface TestRunOutput {
  readonly command: readonly string[];
  /**
   * What it printed, raw, to be read here and shown nowhere: of a file only the path it was handed by
   * comes out. Absent when it never settled, and then nothing is known of its files.
   */
  readonly text?: string;
  /** Where it was started, relative to the step's root: it names its files from there. */
  readonly dir?: string;
  /** The stop ended it. Absent or false: it had ended by itself. */
  readonly stopped?: boolean;
  /** `InFlightRun.gateStops`. */
  readonly gateStops?: readonly string[];
  /** `InFlightRun.unnamedStops`. */
  readonly unnamedStops?: number;
}

const PARALLEL = '--parallel';
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * The files a `bun test` argv names, each once. A filter (`.e2e.test.`) names none, nor does an argv
 * with a filter beside its files: what else that one picks no list of these can say.
 */
export const filesOfRun = (command: readonly string[]): readonly string[] => {
  const picked = command.slice(2).filter((arg) => !arg.startsWith('-'));
  return picked.every((arg) => TEST_FILE.test(arg)) ? [...new Set(picked)] : [];
};

/** `path` as the step's root has it, of a run that was started in `dir`. */
export const fromRoot = (path: string, dir = ''): string =>
  dir === '' || posix.isAbsolute(path) ? path : posix.join(dir, normalPath(path));

const namesFiles = (run: TestRunOutput): boolean => filesOfRun(run.command).length > 0;

const parallelFlag = (command: readonly string[]): string | undefined =>
  command.find((arg) => arg === PARALLEL || arg.startsWith(`${PARALLEL}=`));

export const isParallel = (command: readonly string[]): boolean =>
  parallelFlag(command) !== undefined;

/** The width `--parallel=<n>` states: `undefined` where it states none, and for a serial run. */
export const widthOfRun = (command: readonly string[]): number | undefined => {
  const width = Number(parallelFlag(command)?.slice(PARALLEL.length + 1));
  return width >= 1 ? width : undefined;
};

/**
 * The lines of a run that are the gate's own worker stops, in the order printed: for each file the
 * guard confirmed it stopped (`InFlightRun.gateStops`), the LAST worker-stop line naming it. Every
 * other `worker crashed: SIGKILL` line — an OOM kill, a test killing its own worker — is the run's
 * own crash: kept as printed, and named neither interrupted nor stuck.
 */
export function gateStopLines(
  lines: readonly string[],
  stops: readonly string[] = [],
): readonly number[] {
  const found: number[] = [];
  const pending = new Set(stops);
  // One pass from the end: each path's last line, however wide the batch.
  for (let at = lines.length - 1; at >= 0 && pending.size > 0; at -= 1) {
    const path = workerStopPath(lines[at] ?? '');
    if (path !== undefined && pending.delete(path)) found.push(at);
  }
  return found.reverse();
}

type Verdict = NonNullable<FileOutcome['verdict']>;

function verdictOf(path: string, lines: readonly string[]): Verdict {
  const marks = new Set(lines.map(markOf));
  // `test-verdict.ts`'s one rule for a failure, over this file's lines alone.
  const failed = failingFiles([`${path}:`, ...lines].join('\n'), [path]).length > 0;
  if (failed || marks.has('fail')) return 'failed';
  if (marks.has('pass')) return 'passed';
  return marks.has('skip') || marks.has('todo') ? 'skipped' : 'none';
}

const finished = (path: string, verdict: Verdict): FileOutcome => ({
  path,
  status: 'finished',
  verdict,
});

/** A file that did not finish, or may not have: a test that had failed in it stays failed. */
const unfinished = (path: string, status: FileOutcome['status'], verdict?: Verdict): FileOutcome =>
  verdict === 'failed' ? { path, status, verdict } : { path, status };

/** Bun's last line, `Ran 4 tests across 3 files.` A test that starts a `bun test` prints one too. */
export const isSummary = (line: string): boolean =>
  /^Ran \d+ tests? across \d+ files?\./.test(line);

/**
 * Bun's own headers in the output of `command`: the one answer to whose a line is, for how far a file
 * got and for which one had failed. Without a list to check them against, a test file's name is one.
 */
export function headersOf(command: readonly string[], lines: readonly string[]): Headers {
  const files = filesOfRun(command).map(normalPath);
  if (files.length > 0 && !isParallel(command)) return serialHeaders(lines, files);
  const printed = (): readonly string[] =>
    lines.flatMap((line) => testFileHeader(line) ?? []).map(normalPath);
  const named = new Set(files.length > 0 ? files : printed());
  return { headers: (isParallel(command) ? parallelHeaders : headersIn)(lines, named) };
}

/**
 * Whether a run prints each file's name as it starts it. One that prints failures alone
 * (`onlyFailures`, an agent's shell) has something under each: a failure, or what a test wrote.
 */
export const namesEach = (sections: ReadonlyMap<string, readonly string[]>): boolean =>
  [...sections.values()].some(
    (lines) =>
      lines.every((line) => line === '' || isGroupEnd(line)) ||
      lines.some((line) => ['pass', 'skip', 'todo'].includes(markOf(line) ?? '')),
  );

interface ReadRun extends TestRunOutput {
  readonly files: readonly string[];
  readonly lines: readonly string[];
  /** It ended by itself, and as it should: its last line is bun's summary. */
  readonly ended: boolean;
}

/**
 * A serial run prints a file's header when the file STARTS, so the next one's says that it ended. The
 * last one is where the run was, unless it is the last of all with a summary behind it: the run's own,
 * or one that a test in it printed.
 */
function serialOutcomes({
  command,
  files,
  lines,
  ended,
  stopped,
}: ReadRun): readonly FileOutcome[] {
  const read = headersOf(command, lines);
  const sections = sectionsOf(lines, read);
  const each = namesEach(sections);
  const sure = read.doubt === undefined;
  const last = sections.size - 1;
  return files.map((path, at) => {
    const under = sections.get(path);
    if (under === undefined) return { path, status: each && sure ? 'never_started' : 'unknown' };
    const verdict = verdictOf(path, under);
    // A silent file and one with no test look alike where not each one is named.
    if ((at < last || (ended && sure)) && (each || verdict === 'failed'))
      return finished(path, verdict);
    const over = at === files.length - 1 && under.some(isSummary);
    const running = stopped === true && at === last && each && sure && !over;
    return unfinished(path, running ? 'interrupted' : 'unknown', verdict);
  });
}

/** `✗ a.test.ts (no live workers)`: a file bun gave up, and why. A crash is a result, and no such line. */
function givenUp(line: string): string | undefined {
  const at = line.lastIndexOf(' (');
  return line.startsWith('✗ ') && at > 0 && !line.startsWith(' (worker crashed', at)
    ? normalPath(line.slice(2, at))
    : undefined;
}

/**
 * A `--parallel` run prints a header with a file's first result, so a header is no sign of the end.
 * What was still held is said by the worker stops, one for each worker that was there: where bun named
 * a file for all of them, or for each first one, one that has a result and is not among these had
 * finished.
 *
 * Bun starts a worker again for each one killed, and the stop kills those too. No more stops than
 * workers, and none was a replacement's. Else one that had printed before the first stop, or by it, was
 * a first worker's, and the rest cannot be told apart: a worker with much memory dies after its
 * neighbour's replacement. A file with no result is one with no test, or one that never began.
 */
function parallelOutcomes(run: ReadRun): readonly FileOutcome[] {
  const { command, files, lines, ended, stopped, gateStops, unnamedStops = 0 } = run;
  const stops = gateStopLines(lines, gateStops);
  const read = headersOf(command, lines);
  const sections = sectionsOf(lines, read, new Set(stops));
  const since = stops[0] ?? lines.length;
  const before = new Set(read.headers.flatMap(({ path, at }) => (at < since ? [path] : [])));
  const cut = new Set(stops.map((at) => normalPath(workerStopPath(lines[at] ?? '') ?? '')));
  const width = widthOfRun(command);
  const first = unnamedStops === 0 && cut.size <= (width ?? 0);
  // Each first worker is named: one that bun says nothing of was a replacement, and held none of these.
  const all =
    [...cut].filter((path) => before.has(path)).length >= (width ?? Number.POSITIVE_INFINITY);
  const told = stopped === true ? all || (cut.size > 0 && unnamedStops === 0) : ended;
  const left = new Set(lines.flatMap((line) => givenUp(line) ?? []));
  return files.map((path) => {
    const under = sections.get(path);
    const verdict = under === undefined ? 'none' : verdictOf(path, under);
    if (cut.has(path))
      return unfinished(path, first || before.has(path) ? 'interrupted' : 'unknown', verdict);
    const over = told && before.has(path) && !left.has(path) && verdict !== 'none';
    return over ? finished(path, verdict) : unfinished(path, 'unknown', verdict);
  });
}

/**
 * What one `bun test` says of the files it was handed, in that order. One handed a filter was handed
 * none by name: of a `--parallel` one the files its workers held are known, by their stops.
 */
export function runOutcomes(run: TestRunOutput): readonly FileOutcome[] {
  const { command, dir, gateStops = [], stopped, text } = run;
  const parallel = isParallel(command);
  const handed = filesOfRun(command);
  const files = [
    ...new Set((handed.length === 0 && parallel ? gateStops : handed).map(normalPath)),
  ];
  const outcomes = (): readonly FileOutcome[] => {
    if (text === undefined) return files.map((path) => ({ path, status: 'unknown' }));
    const lines = bunOutputOnce(text)
      .split('\n')
      .map((line) => line.trimEnd());
    const ended = stopped !== true && isSummary(lines.findLast((line) => line !== '') ?? '');
    const read = { ...run, files, lines, ended };
    return parallel ? parallelOutcomes(read) : serialOutcomes(read);
  };
  return outcomes().map((file) => ({ ...file, path: fromRoot(file.path, dir) }));
}

/**
 * Every file of the step, by path: the ones it was to run (`expected`), which no run may have been
 * handed yet, and the ones its runs were. A run handed a filter may have been in any of the first.
 * A failure is the step's, in a file that was cut short as well, whatever another run says of it.
 */
export function fileOutcomes(
  expected: readonly string[],
  runs: readonly TestRunOutput[],
): readonly FileOutcome[] {
  const status = runs.every(namesFiles) ? 'never_started' : 'unknown';
  const outcomes = new Map<string, FileOutcome>(
    expected.map(normalPath).map((path) => [path, { path, status }]),
  );
  for (const one of runs.flatMap(runOutcomes)) {
    if (outcomes.get(one.path)?.verdict !== 'failed') outcomes.set(one.path, one);
  }
  return [...outcomes.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
