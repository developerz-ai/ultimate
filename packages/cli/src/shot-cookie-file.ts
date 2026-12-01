// `x shot --cookie-file <path|->` — the same cookies as `--cookie`, read from a file or standard
// input. A session cookie on argv is readable by every process of the same user for as long as the
// browser run lasts (`ps`, `/proc/<pid>/cmdline`) and a literal command lands in shell history; a
// 0600 file or a pipe is neither. Read and refused before anything boots; skip blank and comment lines.

// why: Bun has no synchronous open, fstat or mode-bits read, and this runs before anything boots.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { BadFlagError } from './errors';
import { quoteArg } from './shell-quote';
import { readCookieFlag, readCookiePair, type ShotCookiePair } from './shot-cookie';

const FLAG = 'cookie-file';
const STDIN_FIX = 'x shot / --cookie-file -   # one name=value per line on standard input';

/** Where the text comes from: injected by a test, standard input and the opened file otherwise. */
export interface CookieFileIo {
  readonly readStdin: () => Promise<string>;
  readonly readFile: (fd: number) => string;
}

const DEFAULT_IO: CookieFileIo = {
  readStdin: () => Bun.stdin.text(),
  readFile: (fd) => readFileSync(fd, 'utf8'),
};

const refuse = (reason: string, fix: string): never => {
  throw new BadFlagError({ flag: FLAG, command: 'shot', reason, fix });
};

const fileFix = (path: string): string =>
  `x shot / --cookie-file ${quoteArg([path])}   # one name=value per line in that file`;

/**
 * A file group or other can read is refused: a session cookie in it is theirs too. Opened once,
 * and its mode and kind read off that descriptor, so a path swapped after the check is never the
 * one read; non-blocking, so a FIFO with no writer is refused rather than waited on forever.
 */
function readOwnerOnly(path: string, io: CookieFileIo): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return refuse(`${path} cannot be read`, 'x shot / --cookie-file <path>   # a file that exists');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return refuse(`${path} is not a regular file`, fileFix('<path>'));
    if ((stat.mode & 0o077) !== 0) {
      return refuse(
        `${path} is readable by group or other (mode ${(stat.mode & 0o777).toString(8)})`,
        `chmod 600 -- ${quoteArg([path])}`,
      );
    }
    return io.readFile(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Each non-blank, non-comment line as a pair; a bad one is refused by its line number, with `fix`
 * naming the same file or standard input, never `--cookie`.
 */
export function parseCookieLines(text: string, fix: string): readonly ShotCookiePair[] {
  const pairs: ShotCookiePair[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const pair = line.trim();
    if (pair === '' || pair.startsWith('#')) return;
    pairs.push(readCookiePair(FLAG, pair, `line ${String(index + 1)}`, fix));
  });
  return pairs;
}

/** `--cookie` then `--cookie-file`, in that order. Never prints a value. */
export async function readCookieSources(
  flags: { readonly cookie: string | undefined; readonly file: string | undefined },
  io: CookieFileIo = DEFAULT_IO,
): Promise<readonly ShotCookiePair[]> {
  const inline = readCookieFlag(flags.cookie);
  if (flags.file === undefined) return inline;
  // An unset variable in `--cookie-file "$F"` must not become a signed-out photograph.
  if (flags.file === '')
    return refuse('is empty: name a file, or "-" for standard input', STDIN_FIX);
  if (flags.file === '-') return [...inline, ...parseCookieLines(await io.readStdin(), STDIN_FIX)];
  const text = readOwnerOnly(flags.file, io);
  return [...inline, ...parseCookieLines(text, fileFix(flags.file))];
}
