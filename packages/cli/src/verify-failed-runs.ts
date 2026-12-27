// What a stopped step's red runs had printed, bounded: a tail of their output, and the `(fail)` lines
// of the `bun test` runs among them, counted whole, named by file, the lines themselves capped. A
// coverage step with hundreds of red slices tells no more than that, and another program's `(fail)` is
// never read as a failing test.

import { bunOutputOnce, testFileHeader } from './bun-output';
import type { ExecResult } from './exec';
import { execOutput } from './exec';
import { fromRoot, headersOf } from './verify-stalled-files';
import { markOf } from './verify-stalled-headers';
import { shownPath } from './verify-stalled-progress';
import { lineAsShown, redactedRun, redactedText, withoutGap } from './verify-stalled-redact';

/** How much of the step's output a timed-out step keeps: what a reader of a red step looks at first. */
export const OUTPUT_TAIL_CHARS = 4_000;

/** How many `(fail)` lines are kept; the count stays whole. */
export const FAILED_LINES = 50;

/** `text`'s last `chars` characters, marked when anything was cut. */
export const clipTail = (text: string, chars: number): string =>
  text.length > chars ? `…${text.slice(-chars)}` : text;

/** Only `bun test` prints the `(fail)` lines read here; any other program's are its own text. */
export const isBunTest = (command: readonly string[]): boolean =>
  command[0] === 'bun' && command[1] === 'test';

/** The failing tests read out of `bun test` output. A `type`: it rides in a finding's `meta`. */
export type FailedTests = {
  readonly count: number;
  /** The first `FAILED_LINES` of them, trimmed. */
  readonly lines: readonly string[];
  /** Each file a failure was printed under, first seen first. */
  readonly files: readonly string[];
};

/** The red runs that had ended before the stop. */
export type FailedRuns = FailedTests & {
  /** The tail of what they printed, together, at most `OUTPUT_TAIL_CHARS` (plus the `…` mark). */
  readonly output: string;
};

/** Which run a text is of. None: a test file's name in it is a header, whatever printed it. */
export interface RunOf {
  readonly command: readonly string[];
  /** `TestRunOutput.dir`. */
  readonly dir?: string;
}

export interface TestFailures {
  /** Reads one `bun test` run's output, raw. `shown` says how a line of it may be repeated. */
  scan(text: string, shown?: (line: string) => string, run?: RunOf): void;
  read(): FailedTests;
}

/** A tally of failing tests, started from `from` when one is given. */
export function testFailures(from?: FailedTests): TestFailures {
  let count = from?.count ?? 0;
  const lines = [...(from?.lines ?? [])];
  // Insertion-ordered: the first file is the one a `fix:` runs, and a repeat costs nothing.
  const files = new Set(from?.files ?? []);
  return {
    scan(text, shown = lineAsShown(text, redactedText(text)), { command, dir } = { command: [] }) {
      const printed = bunOutputOnce(text)
        .split('\n')
        .map((line) => line.trimEnd());
      const { headers, doubt } = headersOf(command, printed);
      const starts = new Set(headers.map(({ at }) => at));
      let file: string | undefined;
      for (const [at, line] of printed.entries()) {
        if (at === doubt) file = undefined;
        else if (starts.has(at)) file = testFileHeader(shown(line));
        else if (/^\s*\(fail\)/.test(line) || markOf(line) === 'fail') {
          count += 1;
          if (lines.length < FAILED_LINES) lines.push(shown(line).trim());
          if (file !== undefined) files.add(shownPath(fromRoot(file, dir)));
        }
      }
    },
    read: () => ({ count, lines: [...lines], files: [...files] }),
  };
}

/** Bun reports on stderr; what a test logs is stdout, and no line there is bun's own. */
export const reportedBy = (result: ExecResult): string =>
  result.stderr.trim() === '' ? result.stdout : result.stderr;

/** A run that had failed before the stop. */
export interface RedRun extends RunOf {
  readonly result: ExecResult;
  /** Its runner gave no result: this is what it had printed by then. */
  readonly part?: boolean;
}

/**
 * What they had printed, together, cut of credentials as of now: a run may have printed what a later
 * one was handed as a secret. Absent when there is none.
 */
export function failedRuns(runs: readonly RedRun[]): FailedRuns | undefined {
  let output = '';
  const tests = testFailures();
  for (const { result, part, ...run } of runs) {
    const text = execOutput(result);
    if (text === '') continue;
    const safe = execOutput(redactedRun(result, part));
    if (isBunTest(run.command)) tests.scan(reportedBy(result), lineAsShown(text, safe), run);
    const shown = withoutGap(safe);
    output = clipTail(output === '' ? shown : `${output}\n${shown}`, OUTPUT_TAIL_CHARS);
  }
  return runs.length === 0 ? undefined : { ...tests.read(), output };
}
