// TEST-ONLY. The one way a fixture links a dependency into its sandbox: a link that is already
// there and already points where this one would is the setup done, by a repeat or by another
// worker that got there first (#1417). Anything else at that path is refused by name, never read
// as success.

// why: Bun has no symlink, lstat or realpath API.
import { lstatSync, realpathSync, symlinkSync } from 'node:fs';
// why: Bun ships no path-resolve primitive.
import { dirname, resolve } from 'node:path';
import { assert, stringField } from '@ultimat3/core';
import { quoteArg } from './shell-quote';

/**
 * A directory link any account can make: a `'dir'` symlink on Windows needs Developer Mode or an
 * elevated shell (EPERM otherwise), a junction does not. POSIX ignores the type entirely.
 */
export const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';

/** What `path` resolves to, or `undefined` when it does not resolve (a dangling link). */
const resolved = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/**
 * Where `target` points once linked at `path`. A POSIX symlink stores a relative target as text and
 * reads it from the link's own directory; Windows makes a junction absolute from the working
 * directory before it is written.
 */
const pointsAt = (target: string, path: string): string =>
  process.platform === 'win32' ? resolve(target) : resolve(dirname(path), target);

/** What already sits at `path`, said for the refusal: a link elsewhere, or not a link at all. */
const describeEntry = (path: string): string => {
  const entry = lstatSync(path);
  if (!entry.isSymbolicLink()) return entry.isDirectory() ? 'a directory' : 'a file';
  const at = resolved(path);
  return at === undefined ? 'a link that resolves nowhere' : `a link to ${at}`;
};

/**
 * `symlinkSync(target, path, DIR_LINK)`, made once. `EEXIST` over a link that resolves to `target`
 * (a relative `target` read as the link reads it) is the link this call would have made; over
 * anything else it is `X_INVARIANT`, naming both. Any other error is thrown as it came: a missing
 * parent or a refused write is not a link to judge.
 */
export function linkOnce(target: string, path: string): void {
  try {
    symlinkSync(target, path, DIR_LINK);
  } catch (error) {
    if (stringField(error, 'code') !== 'EEXIST') throw error;
    const at = lstatSync(path).isSymbolicLink() ? resolved(path) : undefined;
    assert(
      at !== undefined && at === resolved(pointsAt(target, path)),
      `a fixture links ${path} to ${target}, and that path already holds ${describeEntry(path)}`,
      `rm -rf ${quoteArg(path)}   # then rerun the test that set the fixture up`,
    );
  }
}
