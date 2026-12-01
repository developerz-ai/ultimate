// `x shot --cookie-file <path|->` — the same cookies as `--cookie`, read from a file or standard
// input. A session cookie on argv is readable by every process of the same user for as long as the
// browser run lasts (`ps`, `/proc/<pid>/cmdline`) and a literal command lands in shell history; a
// 0600 file or a pipe is neither. One `name=value` per line, blank lines and `#` comments skipped.
// Read, and refused, before anything boots.

// why: Bun has no synchronous mode-bits read, and this runs before anything boots.
import { readFileSync, statSync } from 'node:fs';
import { BadFlagError } from './errors';
import { quoteArg } from './shell-quote';
import { readCookieFlag, readCookiePair, type ShotCookiePair } from './shot-cookie';

const FLAG = 'cookie-file';

/** Where standard input comes from: injected by a test, `Bun.stdin` otherwise. */
export interface CookieFileIo {
  readonly readStdin: () => Promise<string>;
}

const DEFAULT_IO: CookieFileIo = { readStdin: () => Bun.stdin.text() };

const refuse = (reason: string, fix: string): never => {
  throw new BadFlagError({ flag: FLAG, command: 'shot', reason, fix });
};

/** A file group or other can read is refused: a session cookie in it is theirs too. */
function readOwnerOnly(path: string): string {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    return refuse(`${path} cannot be read`, 'x shot / --cookie-file <path>   # a file that exists');
  }
  if ((mode & 0o077) !== 0) {
    return refuse(
      `${path} is readable by group or other (mode ${(mode & 0o777).toString(8)})`,
      `chmod 600 ${quoteArg([path])}`,
    );
  }
  return readFileSync(path, 'utf8');
}

/** Each non-blank, non-comment line as a pair; a bad one is refused by its line number. */
export function parseCookieLines(text: string): readonly ShotCookiePair[] {
  const pairs: ShotCookiePair[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const pair = line.trim();
    if (pair === '' || pair.startsWith('#')) return;
    pairs.push(readCookiePair(FLAG, pair, `line ${String(index + 1)}`));
  });
  return pairs;
}

/** `--cookie` then `--cookie-file`, in that order. Never prints a value. */
export async function readCookieSources(
  flags: { readonly cookie: string | undefined; readonly file: string | undefined },
  io: CookieFileIo = DEFAULT_IO,
): Promise<readonly ShotCookiePair[]> {
  const inline = readCookieFlag(flags.cookie);
  if (flags.file === undefined || flags.file === '') return inline;
  const text = flags.file === '-' ? await io.readStdin() : readOwnerOnly(flags.file);
  return [...inline, ...parseCookieLines(text)];
}
