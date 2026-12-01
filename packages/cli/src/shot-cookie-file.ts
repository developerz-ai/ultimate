// `x shot --cookie-file <path|->` — the same cookies as `--cookie`, read from a file or standard
// input. A session cookie on argv is readable by every process of the same user for as long as the
// browser run lasts (`ps`, `/proc/<pid>/cmdline`) and a literal command lands in shell history; a
// 0600 file or a pipe is neither. Read and refused before anything boots; skip blank and `# ` lines.

// why: Bun has no synchronous open, fstat or mode-bits read, and this runs before anything boots.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { BadFlagError } from './errors';
import { quoteArg } from './shell-quote';
import { readCookieFlag, readCookiePair, type ShotCookiePair } from './shot-cookie';

const FLAG = 'cookie-file';
const STDIN_FIX = 'x shot / --cookie-file -   # one name=value per line on standard input';

/**
 * The most a cookie source may hold. Chrome keeps at most 180 cookies of 4096 bytes for one host,
 * about 720 KiB, so anything past 1 MiB is not a cookie list and is refused before it is decoded.
 */
export const MAX_COOKIE_BYTES = 1024 * 1024;

/** Where the text comes from: injected by a test, standard input and the opened file otherwise. */
export interface CookieFileIo {
  readonly readStdin: () => Promise<string>;
  readonly readFile: (fd: number, path: string) => string;
  /** Whether the path carries an access list, which can grant what mode bits do not. */
  readonly hasAcl: (path: string) => boolean;
}

const refuse = (reason: string, fix: string): never => {
  throw new BadFlagError({ flag: FLAG, command: 'shot', reason, fix });
};

const fileFix = (path: string): string =>
  `x shot / --cookie-file ${quoteArg([path])}   # one name=value per line in that file`;

const tooLarge = (what: string, fix: string): never =>
  refuse(`${what} is over ${String(MAX_COOKIE_BYTES)} bytes, more than any cookie list`, fix);

/** A stream read chunk by chunk, refused as soon as it passes the cap, so it is never held whole. */
export async function readCapped(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > MAX_COOKIE_BYTES) return tooLarge('standard input', STDIN_FIX);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * The descriptor read up to one byte past the cap and refused there, so a file that grew after its
 * size was checked is still never read whole.
 */
export function readFdCapped(fd: number, path: string): string {
  const buffer = new Uint8Array(MAX_COOKIE_BYTES + 1);
  let length = 0;
  for (;;) {
    const read = readSync(fd, buffer, length, buffer.length - length, null);
    if (read === 0) break;
    length += read;
    if (length > MAX_COOKIE_BYTES) return tooLarge(path, fileFix(path));
  }
  return new TextDecoder().decode(buffer.subarray(0, length));
}

/**
 * Whether `ls` reports an access list: a mode column ending in `+`, or, from macOS's `ls -led`,
 * an entry line under the file's own. The entries are the list itself, so a mode column that shows
 * `@` (an extended attribute) where the `+` would be still reads as a list.
 */
export const lsShowsAcl = (output: string): boolean => {
  const lines = output.split('\n').filter((line) => line.trim() !== '');
  return lines[0]?.split(' ')[0]?.[10] === '+' || lines.length > 1;
};

/** macOS's `-e` prints the list's entries; GNU `ls` has no `-e`, and its `+` is the only mark. */
export const aclListing = (platform: string, path: string): readonly string[] =>
  platform === 'darwin' ? ['ls', '-led', '--', path] : ['ls', '-ld', '--', path];

const lsAcl = (path: string): boolean => {
  const run = Bun.spawnSync([...aclListing(process.platform, path)], { timeout: 10_000 });
  // An unreadable answer is treated as a list: refusing is the side that leaks nothing.
  return run.exitCode !== 0 || lsShowsAcl(run.stdout.toString());
};

const DEFAULT_IO: CookieFileIo = {
  readStdin: () => readCapped(Bun.stdin.stream()),
  readFile: readFdCapped,
  hasAcl: lsAcl,
};

/** How an access list comes off, by platform: macOS's chmod, elsewhere POSIX setfacl. */
const aclFix = (path: string): string =>
  `${process.platform === 'darwin' ? 'chmod -N' : 'setfacl -b'} -- ${quoteArg([path])}`;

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
    if (stat.size > MAX_COOKIE_BYTES) return tooLarge(path, fileFix(path));
    // On macOS an access list can grant another user read access to a 0600 file.
    if (io.hasAcl(path)) {
      return refuse(`${path} has an access list that may grant others read access`, aclFix(path));
    }
    return io.readFile(fd, path);
  } finally {
    closeSync(fd);
  }
}

/**
 * A comment is `#` alone or `# ` and text: `#session=abc` is a cookie, since `#` may begin a name.
 */
const isComment = (line: string): boolean => line === '#' || line.startsWith('# ');

/**
 * Each non-blank, non-comment line as a pair; a bad one is refused by its line number, with `fix`
 * naming the same file or standard input, never `--cookie`.
 */
export function parseCookieLines(text: string, fix: string): readonly ShotCookiePair[] {
  const pairs: ShotCookiePair[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const pair = line.trim();
    if (pair === '' || isComment(pair)) return;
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
