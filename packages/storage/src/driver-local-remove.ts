// Single responsibility: how the local disk unlinks one file of an object, and which failures mean
// "already gone". A refused unlink is reported, never swallowed: an erasure sweep that hears
// "deleted" for bytes still on disk repeats the one lie it exists to prevent.

import { renderFixShellArg, stringField } from '@ultimat3/core';
import { deleteFailed } from './errors';

/** `ENOENT` is the one delete failure that means "already in the desired state". */
export const isMissingFile = (error: unknown): boolean => stringField(error, 'code') === 'ENOENT';

/** The path is not there, or a file took the place of a directory on it. Never a refusal. */
export const isGone = (error: unknown): boolean =>
  isMissingFile(error) || stringField(error, 'code') === 'ENOTDIR';

/**
 * `isGone` for the path of ONE file: a name no file may have is nowhere on the disk either. Not for
 * a walk, where a path too long to open is a directory left unread.
 */
export const isNowhere = (error: unknown): boolean =>
  isGone(error) || stringField(error, 'code') === 'ENAMETOOLONG';

/**
 * A directory at an object's path is OTHER keys' parent (`c` beside `c/d`), never an object: no
 * bytes are stored at the key, so deleting it is deleting an absent key. Asked only after an
 * unlink failed, because the errno for "that is a directory" is `EISDIR` on Linux and `EPERM` on
 * macOS — the stat is the portable answer.
 */
const isDirectory = async (path: string): Promise<boolean> =>
  Bun.file(path)
    .stat()
    .then(
      (stats) => stats.isDirectory(),
      () => false,
    );

/** Removes one path under `root`, or reports WHY it could not — a swallowed refusal is a false erasure. */
export async function removeIfPresent(root: string, path: string, key: string): Promise<void> {
  try {
    await Bun.file(path).delete();
  } catch (error) {
    if (isNowhere(error) || (await isDirectory(path))) return;
    throw deleteFailed(
      'local',
      key,
      error,
      // Screened: a key may carry `$(…)` and a root is configuration, and a fix: is pasted.
      `ls -ld ${renderFixShellArg(root, "'<the disk root>'")} && rm -f ${renderFixShellArg(path, "'<the object file>'")}   # make the disk root writable by this process, then retry`,
    );
  }
}
