// Which lines of a `bun test` run's output are bun's own file headers, and what is under each: a test
// can print another file's name too. Where the two cannot be told apart the reading ends (`doubt`).
// Split from `verify-stalled-files.ts`, which reads how far each file got.

import { headerPath } from './bun-output';
import { normalPath } from './test-verdict';

export interface Header {
  readonly path: string;
  readonly at: number;
}

export interface Headers {
  readonly headers: readonly Header[];
  /** The line from which on nobody can say whose the output is. Absent: there is none. */
  readonly doubt?: number;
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

interface Printed extends Header {
  /** Bun leaves a line empty above a header; one behind text with no newline has that above it. */
  readonly alone: boolean;
}

/** Each line that may be a header of one of `files`. Right below a line of bun's own none is. */
export function headersIn(
  lines: readonly string[],
  files: ReadonlySet<string>,
): readonly Printed[] {
  const pathAt = (at: number): string | undefined => {
    const path = normalPath(headerPath(lines[at] ?? '') ?? '');
    return files.has(path) ? path : undefined;
  };
  return lines.flatMap((_line, at) => {
    const path = pathAt(at);
    if (path === undefined) return [];
    const above = lines[at - 1] ?? '';
    const alone = above.trim() === '';
    const below = !alone && (markOf(above) !== undefined || pathAt(at - 1) !== undefined);
    return below ? [] : [{ path, at, alone }];
  });
}

/**
 * A serial run takes its files in the order it was given them and prints each one's name as it starts
 * it, so its headers are the first of `files`, none left out. A name in its turn with no empty line
 * above it counts once the next one has come. One out of turn is a test's own text, or the order is
 * another (`randomize` in `bunfig.toml`), or silent files stand between (`onlyFailures`): `doubt`.
 */
export function serialHeaders(lines: readonly string[], files: readonly string[]): Headers {
  const turn = new Map(files.map((path, at) => [path, at]));
  const headers: Header[] = [];
  const waiting: Header[] = [];
  for (const header of headersIn(lines, new Set(files))) {
    const ahead = (turn.get(header.path) ?? -1) - headers.length;
    // One that has begun is named by a test alone: bun does it once.
    if (ahead < 0) continue;
    if (ahead > waiting.length) return { headers, doubt: waiting[0]?.at ?? header.at };
    waiting.length = ahead;
    waiting.push(header);
    if (header.alone) headers.push(...waiting.splice(0));
  }
  return waiting[0] === undefined ? { headers } : { headers, doubt: waiting[0].at };
}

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

/** The lines under each header, a file printed in pieces put together, up to the `doubt`. */
export function sectionsOf(
  lines: readonly string[],
  { headers, doubt = lines.length }: Headers,
  leave: ReadonlySet<number> = new Set(),
): ReadonlyMap<string, readonly string[]> {
  const sections = new Map<string, string[]>();
  for (const [index, { path, at }] of headers.entries()) {
    const section = sections.get(path) ?? [];
    sections.set(path, section);
    for (let line = at + 1; line < (headers[index + 1]?.at ?? doubt); line += 1) {
      if (!leave.has(line)) section.push(lines[line] ?? '');
    }
  }
  return sections;
}
