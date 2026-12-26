// Per-file evidence belongs to its invocation, not to a step-wide stream of test marks.

// why: Bun exposes no path resolution primitive.
import { resolve } from 'node:path';
import { bunOutputOnce, isGroupEnd, testFileHeader } from './bun-output';
import { posixRelative } from './posix-path';
import type { InFlightRun, StepExpiry } from './verify-deadline';
import { isBunTest } from './verify-failed-runs';
import { isParallelTest } from './verify-timeout-junit';
import { workerStopPath } from './verify-worker-stops';

export type FileVerdict = 'passed' | 'failed' | 'skipped';
export type FileOutcome = { readonly path: string } & (
  | { readonly status: 'finished'; readonly verdict: FileVerdict }
  | { readonly status: 'interrupted' | 'never_started' | 'unknown' }
);

type FileCounts = {
  total: number;
  finished: number;
  passed: number;
  failed: number;
  skipped: number;
  interrupted: number;
  neverStarted: number;
  unknown: number;
};

export type FileOutcomeTally = FileCounts & {
  readonly files: readonly FileOutcome[];
  readonly complete: boolean;
  readonly independentFailure: boolean;
};

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const LOAD_ERROR = /^# Unhandled error between tests\s*$/;
const MARKS: ReadonlyMap<string, FileVerdict> = new Map([
  ['(pass)', 'passed'],
  ['(fail)', 'failed'],
  ['(skip)', 'skipped'],
  ['(todo)', 'skipped'],
]);

function stronger(prior: FileVerdict | undefined, next: FileVerdict): FileVerdict {
  if (prior === 'failed' || next === 'failed') return 'failed';
  return prior === 'passed' || next === 'passed' ? 'passed' : 'skipped';
}

function scanSerial(
  run: InFlightRun,
  name: (path: string) => string,
  owns: (path: string) => boolean,
  settled: boolean,
  fullReporter: boolean,
): Map<string, FileOutcome> {
  const seen = new Map<string, FileOutcome>();
  let path: string | undefined;
  let verdict: FileVerdict | undefined;
  const close = (): void => {
    if (path !== undefined && verdict !== undefined) {
      const prior = seen.get(path);
      seen.set(path, {
        path,
        status: 'finished',
        verdict: stronger(prior?.status === 'finished' ? prior.verdict : undefined, verdict),
      });
    }
  };
  const text = bunOutputOnce(run.output ?? '');
  for (const line of text.split('\n')) {
    const header = testFileHeader(line);
    if (header !== undefined) {
      close();
      const next = name(header);
      path = owns(next) ? next : undefined;
      verdict = undefined;
    } else if (path !== undefined) {
      const mark = LOAD_ERROR.test(line)
        ? 'failed'
        : MARKS.get(line.trimStart().split(/\s/, 1)[0] ?? '');
      if (mark !== undefined) verdict = stronger(verdict, mark);
    }
  }
  if (settled) {
    if (run.ok !== false || /^Ran \d+ tests? across \d+ files?\./m.test(text)) close();
  } else if (
    path !== undefined &&
    (fullReporter || verdict !== 'failed' || /\((?:pass|skip|todo)\)/.test(text))
  ) {
    seen.set(path, { path, status: 'interrupted' });
  }
  return seen;
}

/** Parallel headers scope diagnostics, not completion. JUnit must corroborate the file. */
function loadErrorFiles(lines: readonly string[], name: (path: string) => string): Set<string> {
  const errors = new Set<string>();
  let path: string | undefined;
  for (const line of lines) {
    const header = testFileHeader(line);
    if (header !== undefined) path = name(header);
    else if (isGroupEnd(line)) path = undefined;
    else if (path !== undefined && LOAD_ERROR.test(line)) errors.add(path);
  }
  return errors;
}

/** Paths are reported relative to the verify root, irrespective of the runner's cwd. */
export function fileOutcomes(expiry: StepExpiry): FileOutcomeTally | undefined {
  const root = resolve(expiry.root ?? '.');
  const canonical = (cwd: string, path: string): string => posixRelative(root, resolve(cwd, path));
  const expected = new Map<string, FileOutcome>();
  const selected = expiry.selectedFiles?.map((path) => canonical(root, path)).sort();
  for (const path of selected ?? []) expected.set(path, { path, status: 'never_started' });
  let complete = selected !== undefined;
  const retained = expiry.settled ?? [];
  let independentFailure =
    expiry.failed !== undefined || (expiry.finished?.runs ?? 0) > retained.length;
  const runs = [...retained, ...expiry.inFlight];
  const apply = (next: FileOutcome): void => {
    const prior = expected.get(next.path);
    if (prior?.status === 'finished' && prior.verdict === 'failed') return;
    expected.set(next.path, next);
  };

  for (const [index, run] of runs.entries()) {
    if (run.ok === false) independentFailure = true;
    if (!isBunTest(run.command)) continue;
    const settled = index < retained.length;
    const name = (path: string): string => canonical(run.cwd ?? root, path);
    const args = new Set(
      run.command.filter((arg) => !arg.startsWith('-') && TEST_FILE.test(arg)).map(name),
    );
    const owns = (path: string): boolean =>
      args.size === 0 ? selected === undefined || expected.has(path) : args.has(path);
    const parallel = isParallelTest(run.command);
    const text = run.output ?? '';
    const lines = bunOutputOnce(text).split('\n');
    // Verify's explicit suite invocations disable Bun's failures-only reporter.
    const fullReporter = selected !== undefined && args.size > 0;
    const evidence = parallel
      ? new Map<string, FileOutcome>()
      : scanSerial(run, name, owns, settled, fullReporter);
    if (args.size === 0) {
      // A filter, rather than exact paths, means any selected file may have been submitted.
      for (const path of selected ?? []) {
        if (expected.get(path)?.status === 'never_started') apply({ path, status: 'unknown' });
      }
    }
    for (const path of args) {
      if (selected !== undefined && !expected.has(path)) complete = false;
      apply({ path, status: 'unknown' });
    }
    if (parallel && run.report !== undefined) {
      const loadErrors = loadErrorFiles(lines, name);
      for (const report of run.report) {
        const path = name(report.path);
        if (!owns(path)) continue;
        if (report.status === 'crashed') independentFailure = true;
        let next: FileOutcome = { path, status: 'unknown' };
        if (report.status !== 'crashed') next = { ...report, path };
        // An unknown suite in Bun's report completed with zero test records. Its diagnostic
        // can prove failure, but silence still cannot prove a pass or a skip.
        if (report.status === 'unknown' && loadErrors.has(path)) {
          next = { path, status: 'finished', verdict: 'failed' };
        }
        const prior = evidence.get(path);
        if (prior?.status !== 'finished' || prior.verdict !== 'failed') evidence.set(path, next);
      }
    }
    const stops = new Set((run.gateStops ?? []).map(name));
    const own = new Set(stops);
    for (const line of lines.reverse()) {
      const crash = workerStopPath(line);
      const red =
        crash === undefined
          ? /^\s*✗ .+ \(worker crashed: .+\)/.test(line)
          : !own.delete(name(crash));
      if (red || /^\s*\(fail\)/.test(line)) independentFailure = true;
    }
    for (const path of stops) {
      if (owns(path) && !evidence.has(path)) evidence.set(path, { path, status: 'interrupted' });
    }
    for (const [path, outcome] of evidence) {
      if (selected !== undefined && !expected.has(path)) complete = false;
      apply(outcome);
    }
    // The full serial reporter names a file before it runs any tests, including the first file.
    if (!parallel && !settled && (fullReporter || /\(pass\)|\(skip\)|\(todo\)/.test(text))) {
      const remaining = [...args];
      const last = remaining.findIndex((path) => evidence.get(path)?.status === 'interrupted');
      if (last >= 0 && remaining.slice(0, last).every((path) => evidence.has(path))) {
        for (const path of remaining.slice(last + 1)) {
          if (!evidence.has(path)) apply({ path, status: 'never_started' });
        }
      }
    }
  }

  if (expected.size === 0) return undefined;
  const files = [...expected.values()];
  const tally: FileCounts = {
    total: files.length,
    finished: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    interrupted: 0,
    neverStarted: 0,
    unknown: 0,
  };
  for (const file of files) {
    if (file.status === 'finished') {
      tally.finished += 1;
      tally[file.verdict] += 1;
    } else if (file.status === 'never_started') tally.neverStarted += 1;
    else tally[file.status] += 1;
  }
  return { files, complete, independentFailure, ...tally };
}

export function fileTallyLine(tally: FileOutcomeTally): string {
  return (
    `${String(tally.finished)} of ${String(tally.total)} files had finished: ` +
    `${String(tally.passed)} passed, ${String(tally.failed)} failed, ` +
    `${String(tally.skipped)} skipped; ${String(tally.interrupted)} interrupted; ` +
    `${String(tally.neverStarted)} never started` +
    (tally.unknown === 0 ? '' : `; ${String(tally.unknown)} unknown`)
  );
}
