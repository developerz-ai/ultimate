// One responsibility: a test file NAMED to `bun test`, in which nothing could run because no browser
// driver is registered, fails the run and says the command that runs it. The exit code is all such a
// caller reads, and `0 pass, 1 skip` exits 0 (#1999). A run whose starter reads the counts itself
// says so (`TEST_COUNTED_ENV`), and one that only found the file goes on reporting a skip.

import { afterAll, beforeEach } from 'bun:test';
// why: the verdict is synchronous, and Bun ships no synchronous look at a path.
import { existsSync } from 'node:fs';
// why: Bun ships no path primitives.
import { relative, resolve, sep } from 'node:path';
import { renderCauseValue, singleLine, UltimateError } from '@ultimat3/core';
import { readCmdline } from './preload-timeout';
import { filterArg } from './rerun-arg';

/**
 * `1` in the environment of a `bun test` whose starter counts what ran: `x verify` and `x test` name
 * their files too, and on a machine without a browser they owe a SKIPPED step, not a red one.
 */
export const TEST_COUNTED_ENV = 'ULTIMATE_TEST_COUNTED';

/** cli's `CLI_COMMAND_ENV` (`cli-runner.ts`), which this package may not import: a wrapper's own `x`. */
const CLI_COMMAND_ENV = 'ULTIMATE_CLI_COMMAND';

interface Place {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const here = (): Place => ({ cwd: process.cwd(), env: Bun.env });

/** What runs this app's CLI. Printed by `bun test`, where nothing turns a bare `x` into this. */
const runner = (env: Place['env']): string => {
  const named = env[CLI_COMMAND_ENV]?.trim() ?? '';
  return named === '' ? 'bunx x' : singleLine(named);
};

const toPosix = (path: string): string => path.replaceAll(sep, '/');

/** From `cwd`, and without the `../` of a file outside it, which no path from the app's root has. */
const shown = (file: string, cwd: string): string =>
  toPosix(relative(cwd, file)).replace(/^(?:\.\.\/)+/, '');

/** The command that runs the e2e tests of `file` in a browser. */
export const e2eFileCommand = (file: string, { cwd, env }: Place = here()): string =>
  `${runner(env)} test e2e --filter ${filterArg(shown(file, cwd))}`;

/** The flags whose value, in the argument after them, may well be a test file's name. */
const NAME_VALUED: readonly string[] = ['-t', '--test-name-pattern', '--path-ignore-patterns'];

/** Such a flag, its value in it or not: `-t`, `-tpaints`, `--test-name-pattern=paints`. */
const takesName = (arg: string): boolean =>
  arg.startsWith('-t') || NAME_VALUED.some((flag) => arg.split('=')[0] === flag);

/**
 * Whether one of `args` is `file` itself: not its directory, nor a part of its name, nor what a flag
 * was given. The end of its path is enough only where the argument is no file's path from `cwd`:
 * `e2e/one.e2e.test.ts` is that one, and not `apps/web/e2e/one.e2e.test.ts` as well.
 */
export function namesFile(
  args: readonly string[],
  file: string,
  cwd: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  const asked = args.filter((_, at) => !NAME_VALUED.includes(args[at - 1] ?? ''));
  return asked.some((name) => {
    const path = resolve(cwd, name);
    return path === file || (file.endsWith(`/${name}`) && !exists(path));
  });
}

interface Disk {
  readonly cwd: string;
  readonly exists: (path: string) => boolean;
}

interface CommandLine {
  readonly pid: number;
  readonly ppid: number;
  /** A process's arguments, NUL-joined; `null` where they cannot be read (Windows). */
  readonly read: (pid: number) => string | null;
}

/**
 * The words of a `ps` line that stand for arguments, or none where one word might not: `ps` prints an
 * argument's spaces as it prints those between two (`psCmdline`), so `./sign in.e2e.test.ts` may be one
 * file or two. Every word has to be accounted for, as an option, an option's value or a path that is
 * there; and none after a pattern counts, whose words may be anything.
 */
function wordsAsArguments(words: readonly string[], { cwd, exists }: Disk): readonly string[] {
  const own = words.slice(words.indexOf('test') + 1);
  const pattern = own.findIndex(takesName);
  const asked = pattern === -1 ? own : own.slice(0, pattern);
  const isValue = (word: string, at: number): boolean =>
    asked[at - 1]?.startsWith('-') === true && !word.includes('/');
  const known = (word: string, at: number): boolean =>
    word.startsWith('-') || isValue(word, at) || exists(resolve(cwd, word));
  return asked.every(known) ? asked : [];
}

/**
 * What the run was started with. A `--parallel` worker's own command line names no file, so its
 * parent's is read. Empty where neither can be, or where it can be read two ways: a run that cannot
 * be judged stays a skip.
 */
export function runArguments(
  { pid, ppid, read }: CommandLine = {
    pid: process.pid,
    ppid: process.ppid,
    read: readCmdline,
  },
  disk: Disk = { cwd: process.cwd(), exists: existsSync },
): readonly string[] {
  const argsIn = (line: string): readonly string[] => line.split('\0').filter((arg) => arg !== '');
  const own = read(pid) ?? '';
  const line = argsIn(own).includes('--test-worker') ? (read(ppid) ?? '') : own;
  return line.endsWith('\0') ? argsIn(line) : wordsAsArguments(argsIn(line), disk);
}

export class E2eFileNotRunError extends UltimateError {
  constructor({ files, ...place }: { readonly files: readonly string[] } & Place) {
    const [first = '', ...more] = files;
    // One `--filter` is one part of a path, so several files are the whole suite's command.
    const command =
      more.length === 0 ? e2eFileCommand(first, place) : `${runner(place.env)} test e2e`;
    const named = files.map((file) => renderCauseValue(shown(file, place.cwd))).join(', ');
    super({
      code: 'X_TEST_FIXTURE_UNAVAILABLE',
      // The command here too: of an error a hook throws, `bun test` prints the message alone.
      cause: `${named} was named to bun test and none of its tests ran: an e2eTest needs a browser, which ${command} starts and bun test alone does not`,
      fix: command,
    });
  }
}

/** Files with an `e2eTest` no driver was there for, and files in which any test ran. */
const withheld = new Set<string>();
const tested = new Set<string>();

/** Called by `e2eTest` as it skips for want of a driver: `Bun.main` is the file being loaded. */
export const noteWithheld = (): void => {
  withheld.add(Bun.main);
};

/** The verdict at the end of the run, from the app's preload. */
export function installNamedE2eVerdict(): void {
  if (Bun.env[TEST_COUNTED_ENV] === '1') return;
  const { cwd, env } = here();
  // Not called for a skipped test, so what it marks is a file that tested something.
  beforeEach(() => {
    tested.add(Bun.main);
  });
  afterAll(() => {
    const unrun = [...withheld].filter((file) => !tested.has(file));
    if (unrun.length === 0) return;
    const args = runArguments();
    const files = unrun.filter((file) => namesFile(args, file, cwd));
    if (files.length > 0) throw new E2eFileNotRunError({ files, cwd, env });
  });
}
