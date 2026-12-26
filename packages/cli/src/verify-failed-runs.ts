// What a gate step's red runs printed before its deadline, kept as they settle and bounded: a tail
// of their output, and the `(fail)` lines of the `bun test` runs among them — counted whole, named
// by file, the lines themselves capped. A coverage step with hundreds of red slices holds no more
// than that, and another program's `(fail)` is never read as a failing test.

import { bunOutputOnce, testFileHeader } from './bun-output';
import { lineAsShown, redactedOutput, redactedText, withoutGap } from './verify-stalled-redact';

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

/** The red runs that settled before the deadline. */
export type FailedRuns = FailedTests & {
  /** The tail of what they printed, together, at most `OUTPUT_TAIL_CHARS` (plus the `…` mark). */
  readonly output: string;
};

export interface TestFailures {
  /** Reads one `bun test` run's output, raw. `shown` says how a line of it may be repeated. */
  scan(text: string, shown?: (line: string) => string): void;
  read(): FailedTests;
}

/** A tally of failing tests, started from `from` when one is given. */
export function testFailures(from?: FailedTests): TestFailures {
  let count = from?.count ?? 0;
  const lines = [...(from?.lines ?? [])];
  // Insertion-ordered: the first file is the one a `fix:` runs, and a repeat costs nothing.
  const files = new Set(from?.files ?? []);
  return {
    scan(text, shown = lineAsShown(text, redactedText(text))) {
      let file: string | undefined;
      for (const raw of bunOutputOnce(text).split('\n')) {
        const line = raw.trimEnd();
        const header = testFileHeader(line);
        if (header !== undefined) file = testFileHeader(shown(line));
        else if (/^\s*\(fail\)/.test(line)) {
          count += 1;
          if (lines.length < FAILED_LINES) lines.push(shown(line).trim());
          if (file !== undefined) files.add(file);
        }
      }
    },
    read: () => ({ count, lines: [...lines], files: [...files] }),
  };
}

export interface FailedRunsTally {
  /**
   * One run that settled red: `command` is its argv, `text` everything it printed, raw. Nothing of it
   * is kept but what was cut of credentials, before a line or a tail was taken: `safe`, line for line,
   * where the caller has cut each of its streams apart.
   */
  add(command: readonly string[], text: string, safe?: string): void;
  /** Absent until a red run was added. */
  read(): FailedRuns | undefined;
}

export function failedRunsTally(): FailedRunsTally {
  let runs = 0;
  let output = '';
  const tests = testFailures();
  return {
    add(command, text, safe = redactedOutput(command, text)) {
      runs += 1;
      if (text === '') return;
      if (isBunTest(command)) tests.scan(text, lineAsShown(text, safe));
      const shown = withoutGap(safe);
      output = clipTail(output === '' ? shown : `${output}\n${shown}`, OUTPUT_TAIL_CHARS);
    },
    read: () => (runs === 0 ? undefined : { ...tests.read(), output }),
  };
}
