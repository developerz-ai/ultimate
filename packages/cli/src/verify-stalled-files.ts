// How far a stopped step's `bun test` runs got, file by file: finished and with what verdict, cut by
// the stop, never started, or not told. Only what bun itself printed counts, and a doubt is never
// read as a pass: the finding's `fix:` leaves out every file that is said to have finished here.

import { bunOutputOnce } from './bun-output';
import { failingFiles, normalPath } from './test-verdict';
import { markOf, parallelHeaders, sectionsOf, serialHeaders } from './verify-stalled-headers';
import { workerStopPath } from './verify-worker-stops';

/** One test file of a stopped step. A `type`: it rides in `Finding.meta`. */
export type FileOutcome = {
  /** Relative to the step's root, as the suite's discovery spells it. */
  readonly path: string;
  /**
   * As the step was stopped: `interrupted` was running, `never_started` had printed nothing, and of
   * an `unknown` one its run did not say (a run whose workers could not be asked, on Windows).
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
  /** The stop ended it. Absent or false: it had ended by itself. */
  readonly stopped?: boolean;
  /** `InFlightRun.gateStops`. */
  readonly gateStops?: readonly string[];
  /** `InFlightRun.unnamedStops`. */
  readonly unnamedStops?: number;
}

const PARALLEL = '--parallel';
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** The files a `bun test` argv names, each once: a filter (`.e2e.test.`) names none. */
export const filesOfRun = (command: readonly string[]): readonly string[] => [
  ...new Set(command.slice(2).filter((arg) => !arg.startsWith('--') && TEST_FILE.test(arg))),
];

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

/** A file that did not finish: a test that had failed in it stays failed. */
const unfinished = (path: string, status: FileOutcome['status'], lines?: readonly string[]) =>
  lines !== undefined && verdictOf(path, lines) === 'failed'
    ? ({ path, status, verdict: 'failed' } as const)
    : { path, status };

/** Bun's last line, `Ran 4 tests across 3 files.`: how many files it got through. */
const CLOSING = /^Ran (\d+) tests? across (\d+) files?\./;
interface Closing {
  readonly tests: number;
  readonly files: number;
}
/** Of a stopped run only when it counts every file: a test can print a run's closing line too. */
function closingOf(lines: readonly string[], files: number, stopped: boolean): Closing | undefined {
  const said = CLOSING.exec(lines.findLast((line) => line !== '') ?? '');
  if (said === null || (stopped && Number(said[2]) < files)) return undefined;
  return { tests: Number(said[1]), files: Number(said[2]) };
}

/** What bun counts of these lines as tests: an error outside a test is a failed one to it. */
const countedOf = (lines: readonly string[]): number =>
  lines.filter((line) => markOf(line) !== undefined || line.startsWith('# Unhandled error')).length;

interface ReadRun {
  readonly files: readonly string[];
  readonly lines: readonly string[];
  readonly closing: Closing | undefined;
}

/**
 * The files a run says nothing of. `--parallel` prints no header for a file without a test, so they
 * had finished when bun's closing line counts them all, and else they never started.
 */
const silent = ({ files, closing }: ReadRun, printed: ReadonlyMap<string, unknown>) => {
  const quiet = files.filter((path) => !printed.has(path));
  const over = closing !== undefined && closing.files - printed.size >= quiet.length;
  return (path: string): FileOutcome =>
    over ? finished(path, 'none') : { path, status: 'never_started' };
};

/**
 * A serial run prints a file's header when the file STARTS: the last one is where it was, unless a
 * name behind it may be a header or a test's text (`undecided`), and then it was in one of these. A
 * run that a test started prints a closing line too, of as many files perhaps. A stopped run's own
 * comes when each file has its header, and counts the tests that were printed.
 */
function serialOutcomes(read: ReadRun, stopped: boolean): readonly FileOutcome[] {
  const { headers, undecided, ordered, doubted } = serialHeaders(read.lines, read.files);
  const every = sectionsOf(read.lines, [...headers, ...undecided]);
  const tests = countedOf(read.lines);
  const own = !stopped || (every.size === read.files.length && read.closing?.tests === tests);
  const run = own ? read : { ...read, closing: undefined };
  // Each file had its header where bun closed the run over all of them.
  const over = run.closing !== undefined && run.closing.files >= read.files.length;
  const open = new Set(over ? [] : undecided.map(({ path }) => path));
  const begun = new Set(headers.map(({ path }) => path));
  const sections = over ? every : new Map([...every].filter(([path]) => begun.has(path)));
  const last = run.closing === undefined ? headers.at(-1)?.path : undefined;
  const marks = new Set(run.lines.map(markOf));
  // A reporter set to print failures alone (`bunfig.toml`): its last header is the last failure, and
  // before the first it prints none, though a full one names a file as it starts.
  const failuresOnly =
    !ordered && stopped && marks.has('fail') && !marks.has('pass') && !marks.has('skip');
  const mute = stopped && sections.size === 0;
  const unprinted = silent(run, sections);
  return run.files.map((path) => {
    const lines = sections.get(path);
    if (lines === undefined) {
      const doubt = failuresOnly || mute || open.has(path) || (stopped && doubted.has(path));
      return doubt ? { path, status: 'unknown' } : unprinted(path);
    }
    if (path === last && open.size > 0) return unfinished(path, 'unknown', lines);
    if (path !== last || failuresOnly) return finished(path, verdictOf(path, lines));
    // A process that ended by itself and printed no summary died in this file.
    return stopped ? unfinished(path, 'interrupted', lines) : finished(path, 'failed');
  });
}

const NO_WORKER = /^(?:no live workers|failed to (?:re)?spawn test worker)/;

/** `✗ a.test.ts (no live workers)`: a file that ended with no result of its own, and why. */
function crossedOut(line: string): { readonly path: string; readonly why: string } | undefined {
  const at = line.lastIndexOf(' (');
  if (!line.startsWith('✗ ') || at < 0) return undefined;
  return { path: normalPath(line.slice(2, at)), why: line.slice(at + 2) };
}

/**
 * The files bun gave up because no worker was left to take them. It
 * does so after a stop, when each worker it starts again is killed as well, and its closing line
 * counts them. Any other reason but a crash, which is a failure, leaves the file in doubt.
 */
function givenUp(
  lines: readonly string[],
  files: ReadonlySet<string>,
): ReadonlyMap<string, FileOutcome['status']> {
  const left = new Map<string, FileOutcome['status']>();
  for (const line of lines) {
    const { path, why } = crossedOut(line) ?? { path: '', why: '' };
    if (!files.has(path) || why.startsWith('worker crashed')) continue;
    left.set(path, NO_WORKER.test(why) ? 'never_started' : 'unknown');
  }
  return left;
}

/**
 * A `--parallel` run prints a header with a file's first result, so a header is no sign of the end:
 * what is still held is said by the worker stops. Bun starts a worker again for each one killed, and
 * the stop kills those too. Their order is no sign of which is which: a worker with much memory dies
 * after its neighbour's replacement. A file printed before the first stop, or by it, was a first
 * worker's; where these are not one for each worker, the rest cannot be told apart. With
 * fewer stops than workers, or a killed worker that bun named no file for, and no closing line, any
 * file printed so far may be the one that worker held. Where the run states no width, so may each.
 * A stopped run's own closing line counts what was printed of its files: one for each that was
 * crossed out, whatever it had printed before. One that counts more is another run's, or that of a
 * reporter that prints failures alone, and then no header is no sign that a file had not started.
 */
function parallelOutcomes(
  read: ReadRun,
  stopped: boolean,
  width: number | undefined,
  { gateStops, unnamedStops = 0 }: Pick<TestRunOutput, 'gateStops' | 'unnamedStops'>,
): readonly FileOutcome[] {
  const files = new Set(read.files);
  const stops = gateStopLines(read.lines, gateStops);
  const headers = parallelHeaders(read.lines, files);
  const sections = sectionsOf(read.lines, headers, new Set(stops));
  const crossed = read.lines.flatMap((line) => crossedOut(line)?.path ?? []);
  const gone = new Set(crossed);
  const ran = [...sections].flatMap(([path, lines]) => (gone.has(path) ? [] : lines));
  const tests = countedOf(ran) + crossed.length;
  const run = !stopped || read.closing?.tests === tests ? read : { ...read, closing: undefined };
  const marks = new Set([...sections.values()].flat().map(markOf));
  const mute =
    stopped &&
    !['pass', 'skip', 'todo'].some((mark) => marks.has(mark)) &&
    (marks.has('fail') || (read.closing?.tests ?? 0) > tests);
  // A file first printed after the stop is a restarted worker's: it had not started before it.
  const since = stops[0] ?? run.lines.length;
  const before = new Set(headers.filter(({ at }) => at < since).map(({ path }) => path));
  const cut = stops.map((at) => normalPath(workerStopPath(run.lines[at] ?? '') ?? ''));
  const first = new Set(cut.filter((path) => before.has(path)));
  const most = Math.min(width ?? Number.POSITIVE_INFINITY, run.files.length);
  const told = (cut.length >= most && unnamedStops === 0) || run.closing !== undefined;
  // No more stops than workers and each of them named: nothing says that one was replaced.
  const each = width !== undefined && cut.length <= most && unnamedStops === 0;
  const held = new Set(each ? cut : first);
  const left = givenUp(run.lines, files);
  const stoppedLate = new Set(cut);
  const unprinted = silent(run, sections);
  return run.files.map((path) => {
    const lines = sections.get(path);
    if (held.has(path)) return unfinished(path, 'interrupted', lines);
    if (stoppedLate.has(path) && held.size < most) return unfinished(path, 'unknown', lines);
    const why = left.get(path);
    if (why !== undefined) return unfinished(path, why, lines);
    if (!told) return unfinished(path, 'unknown', lines);
    if (lines === undefined) return mute ? { path, status: 'unknown' } : unprinted(path);
    if (before.has(path)) return finished(path, verdictOf(path, lines));
    const late = unfinished(path, 'interrupted', lines);
    return late.verdict === undefined ? { path, status: 'never_started' } : late;
  });
}

/** What one `bun test` says of the files it was handed, in that order. */
export function runOutcomes(run: TestRunOutput): readonly FileOutcome[] {
  const files = [...new Set(filesOfRun(run.command).map(normalPath))];
  if (run.text === undefined) return files.map((path) => ({ path, status: 'unknown' }));
  const lines = bunOutputOnce(run.text)
    .split('\n')
    .map((line) => line.trimEnd());
  const stopped = run.stopped === true;
  const read = { files, lines, closing: closingOf(lines, files.length, stopped) };
  return isParallel(run.command)
    ? parallelOutcomes(read, stopped, widthOfRun(run.command), run)
    : serialOutcomes(read, stopped);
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
