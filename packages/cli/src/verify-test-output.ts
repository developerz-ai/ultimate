// What a suite printed, cut to what a reader can use. Counts and file names are read from the raw
// text first: this one is for the step's `output`, on screen and in `--json`.

import { TEST_COUNTED_ENV } from '@ultimat3/testing';
import { isGroupEnd, plainBunOutput, testFileHeader } from './bun-output';

type Env = Readonly<Record<string, string | undefined>>;

/** What makes bun print red files only: an agent's terminal. */
const REPORTER_KEYS = ['CLAUDECODE', 'REPL_ID', 'AGENT'] as const;

/** Bun's own reading of them (1.5): `AGENT` is `1` alone, the others anything but off. */
export const failuresOnly = (env: Env): boolean =>
  REPORTER_KEYS.some((key) => {
    const value = env[key] ?? '';
    return key === 'AGENT' ? value === '1' : !['', '0', 'false'].includes(value);
  });

/**
 * The child's overrides of a run whose output this process reads: bun names every file, whoever the
 * reader is (`forReader` hides from an agent what bun would have), and the child is told its counts
 * are read here, so a named e2e file with no browser is the skipped step the counts make of it.
 */
export const everyFileEnv = (env: Env): Record<string, string | undefined> => ({
  ...Object.fromEntries(
    REPORTER_KEYS.filter((key) => env[key] !== undefined).map((key) => [key, undefined]),
  ),
  [TEST_COUNTED_ENV]: '1',
});

const QUIET = /^\((?:pass|skip|todo)\) /;

/**
 * `output` as bun prints it for the reader `env` describes. For an agent: no line for a test that
 * passed or skipped, and no header over a file that said nothing else.
 */
export function forReader(output: string, env: Env): string {
  if (!failuresOnly(env)) return output;
  const out: string[] = [];
  let header: string | undefined;
  // Judged on the plain line, handed on as printed: the two split alike, escapes hold no newline.
  const plain = plainBunOutput(output).split('\n');
  for (const [at, line] of output.split('\n').entries()) {
    const read = plain[at] ?? line;
    if (testFileHeader(read) !== undefined) header = line;
    else if (isGroupEnd(read)) {
      // A group whose header was dropped has nothing left to close.
      if (header === undefined) out.push(line);
      header = undefined;
    } else if (read.trim() === '') {
      if (header === undefined && out.at(-1)?.trim() !== '') out.push(line);
    } else if (!QUIET.test(read)) {
      if (header !== undefined) out.push(header);
      header = undefined;
      out.push(line);
    }
  }
  return out.join('\n');
}

/** Bun shows at most 1,024 characters of a source line, so a caret past that points at nothing. */
const SOURCE_CHARS = 1_024;
/** The longest line kept whole: past any `::error` annotation or diff line a person reads. */
export const LINE_CHARS = 2_000;
const TAIL_CHARS = 400;

/**
 * `output` without the stray caret, every overlong line down to its start, its end and how many
 * characters went. Bun prints a source-mapped frame's own short lines but puts the `^` at the
 * GENERATED column, so one failing island test was a 60,120-character line of spaces.
 */
export const readableTestOutput = (output: string): string =>
  output
    .split('\n')
    .filter((line) => line.length <= SOURCE_CHARS || line.trim() !== '^')
    .map((line) => {
      const lost = line.length - LINE_CHARS;
      return lost <= 0
        ? line
        : `${line.slice(0, LINE_CHARS - TAIL_CHARS)}…[${lost}]…${line.slice(-TAIL_CHARS)}`;
    })
    .join('\n');
