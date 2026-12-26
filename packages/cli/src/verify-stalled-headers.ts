// Which lines of a `bun test` run's output are bun's own file headers, and what is under each: a test
// can print another file's name too. Split from `verify-stalled-files.ts`, which reads the verdicts.

import { headerPath } from './bun-output';
import { normalPath } from './test-verdict';

interface Header {
  readonly path: string;
  readonly at: number;
  /** Bun leaves a line empty above a header; a path a test prints has the test's lines above it. */
  readonly alone: boolean;
}

const headersIn = (lines: readonly string[], files: ReadonlySet<string>): readonly Header[] =>
  lines.flatMap((line, at) => {
    const printed = headerPath(line);
    const path = printed === undefined ? undefined : normalPath(printed);
    if (path === undefined || !files.has(path)) return [];
    return [{ path, at, alone: (lines[at - 1] ?? '').trim() === '' }];
  });

/**
 * A serial run takes its files in the order it was given them, so a header out of turn is a test's
 * own text, empty line or not. One with no empty line above (the file before it ended on text with
 * no newline) counts once the file after it has begun; until then it is `undecided`, a header or a
 * test's text. Where the turns fit fewer than half of the paths printed, the order is another
 * (`randomize` in `bunfig.toml`) and says nothing. `doubted` are the paths set apart as a header is
 * that were taken for a test's own text: a shuffled run cut in its second file prints the same.
 */
export function serialHeaders(
  lines: readonly string[],
  files: readonly string[],
): {
  readonly headers: readonly Header[];
  readonly undecided: readonly Header[];
  readonly ordered: boolean;
  readonly doubted: ReadonlySet<string>;
} {
  const found = headersIn(lines, new Set(files));
  const turn = new Map(files.map((path, at) => [path, at]));
  const headers: Header[] = [];
  const doubtful: Header[] = [];
  for (const header of found) {
    const ahead = (turn.get(header.path) ?? -1) - headers.length;
    if (ahead < 0 || ahead > doubtful.length) continue;
    doubtful.length = ahead;
    doubtful.push(header);
    if (header.alone) headers.push(...doubtful.splice(0));
  }
  const alone = found.filter((header) => header.alone);
  const apart = new Set(alone.map(({ path }) => path));
  const ordered = headers.length * 2 >= apart.size;
  if (!ordered) {
    const last = alone.at(-1)?.at ?? -1;
    const undecided = found.filter(({ path, at }) => at > last && !apart.has(path));
    return { headers: alone, undecided, ordered, doubted: new Set() };
  }
  for (const { path } of headers) apart.delete(path);
  return { headers, undecided: doubtful, ordered, doubted: apart };
}

const MARK = /^\((pass|fail|skip|todo)\) /;
/** Bun's line behind text a test wrote with no newline: told from that text by its duration. */
const DURATION = / \[\d+(?:\.\d+)?m?s\]$/;
/** Longer than any duration: a line may be megabytes long, and only its end is asked first. */
const DURATION_CHARS = 32;

function gluedMark(line: string): string | undefined {
  const duration = DURATION.exec(line.slice(-DURATION_CHARS))?.[0];
  if (duration === undefined) return undefined;
  const marks = ['pass', 'fail'].map((mark) => ({ mark, at: line.indexOf(`(${mark}) `) }));
  // A name of one letter at least stands between the mark and the duration.
  const ends = line.length - duration.length - '(pass) '.length;
  const found = marks.filter(({ at }) => at >= 0 && at < ends).sort((a, b) => a.at - b.at);
  return found[0]?.mark;
}

/** What bun says of one test on this line, if it does: `pass`, `fail`, `skip` or `todo`. */
export const markOf = (line: string): string | undefined => MARK.exec(line)?.[1] ?? gluedMark(line);

/** What bun says of a file besides its tests: an error between them, a worker that is gone. */
const BROKEN = /^# Unhandled error|^\s*✗ .+ \(worker crashed: /;

/**
 * `--parallel` prints a header when it has a result to put under it, so one that follows another
 * file's with nothing between them but text is that file's own output.
 */
export function parallelHeaders(
  lines: readonly string[],
  files: ReadonlySet<string>,
): readonly Header[] {
  const found = new Map(headersIn(lines, files).map((header) => [header.at, header]));
  const headers: Header[] = [];
  let told = true;
  for (const [at, line] of lines.entries()) {
    const header = found.get(at);
    if (header?.alone === true && told) {
      headers.push(header);
      told = false;
    } else if (markOf(line) !== undefined || BROKEN.test(line)) told = true;
  }
  return headers;
}

/** The lines under each header, a file printed in pieces put together. */
export function sectionsOf(
  lines: readonly string[],
  headers: readonly Header[],
  leave: ReadonlySet<number> = new Set(),
): ReadonlyMap<string, readonly string[]> {
  const sections = new Map<string, string[]>();
  for (const [index, { path, at }] of headers.entries()) {
    const section = sections.get(path) ?? [];
    sections.set(path, section);
    for (let line = at + 1; line < (headers[index + 1]?.at ?? lines.length); line += 1) {
      if (!leave.has(line)) section.push(lines[line] ?? '');
    }
  }
  return sections;
}
