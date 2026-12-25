// Single responsibility: one page of the local disk's listing — every object key under a prefix,
// the `.meta/` sidecar tree kept out of the namespace, ordered, cut at the cursor, and a refused
// walk reported rather than read as an empty disk (`sweepOrphans` trusts this listing).

// why: Bun has no listing of a directory; this is the type of an entry in Node's.
import type { Dirent } from 'node:fs';
// why: Bun has no listing of a directory. Its `Glob.scan` opens every directory, the unwanted ones
// too, and throws `ENOENT` for all of them when one is deleted before it is read; the `recursive`
// of `readdir` leaves out a directory refused with `EPERM`, and nobody hears of it.
import { readdir } from 'node:fs/promises';
import { type Page, pageOf, renderFixShellArg, stringField } from '@ultimat3/core';
import type { StorageListEntry } from './driver';
import { isMissingFile } from './driver-local-remove';
import { listFailed } from './errors';
import { META_DIR } from './path';

/** What a directory holds. The seam a test deletes one at, after its parent named it. */
export type ReadDirectory = (path: string) => Promise<readonly Dirent[]>;

const REAL_READ: ReadDirectory = (path) => readdir(path, { withFileTypes: true });

export interface LocalListInput {
  readonly root: string;
  readonly prefix: string;
  /** The last key of the previous page; keys at or before it are skipped. */
  readonly cursor: string | undefined;
  /** A positive integer, already resolved by `resolveListLimit`. */
  readonly limit: number;
  /** Each key's listing view; `undefined` drops a key that went away mid-page. */
  readonly head: (key: string) => Promise<StorageListEntry | undefined>;
}

/**
 * Whether a key with this prefix can lie under `directory`, which ends in `/`. This is what keeps
 * `.meta/<key>.json` out of the object namespace. Folded like `assertSafeKey`'s reservation:
 * `.META/` and `.meta/` are one directory on APFS and NTFS, and listing a key `get()` would refuse
 * is the worse half.
 */
const mayHold = (directory: string, prefix: string): boolean =>
  directory.toLowerCase() !== `${META_DIR}/` &&
  (directory.startsWith(prefix) || prefix.startsWith(directory));

/**
 * Every key under the prefix, in order. A directory that is gone when the walk gets to it held
 * nothing that is still there, so it ends itself and not the walk; a root that is not there is a
 * disk nobody has written to yet. Any other refusal throws: unread is not empty.
 */
async function keysUnder(
  root: string,
  prefix: string,
  read: ReadDirectory,
): Promise<readonly string[]> {
  const keys: string[] = [];
  const directories = [''];
  // It grows while it is walked: each directory adds the ones it holds.
  for (const directory of directories) {
    const entries = await read(`${root}/${directory}`).catch((error: unknown) => {
      // A file where a directory was is that directory gone; where the ROOT should be, a refusal.
      const replaced = directory !== '' && stringField(error, 'code') === 'ENOTDIR';
      if (isMissingFile(error) || replaced) return [];
      throw error;
    });
    for (const entry of entries) {
      const path = `${directory}${entry.name}`;
      if (entry.isFile() && path.startsWith(prefix)) keys.push(path);
      else if (entry.isDirectory() && mayHold(`${path}/`, prefix)) directories.push(`${path}/`);
    }
  }
  return keys.sort();
}

export async function listLocalPage(
  input: LocalListInput,
  read: ReadDirectory = REAL_READ,
): Promise<Page<StorageListEntry>> {
  const { root, prefix, cursor, limit } = input;
  const rows: StorageListEntry[] = [];
  let last: string | null = null;
  try {
    for (const key of await keysUnder(root, prefix, read)) {
      // The cursor IS the last key of the previous page — lexicographic order keeps it stable.
      if (cursor !== undefined && key <= cursor) continue;
      // Minted only when a key PAST the page exists, so a full last page answers no cursor.
      if (rows.length === limit) return pageOf(rows, last);
      const row = await input.head(key);
      // Gone since the walk: the next key takes its place, or a page could be empty before the end.
      if (row !== undefined) rows.push(row);
      last = key;
    }
  } catch (error) {
    // A bare `catch` reported every refusal as "this disk is empty" — `EACCES` on the root,
    // `ENOTDIR` on a root that is a file, an I/O error on the mount. `sweepOrphans` walks `list()`,
    // so that swallow certified an unreadable prefix as having no orphans: the same false report
    // `delete()`'s `.catch(() => undefined)` used to make, one call to the left.
    throw listFailed(
      'local',
      prefix,
      error,
      `ls -ld ${renderFixShellArg(root, "'<the disk root>'")}   # make the disk root readable by this process, then retry`,
    );
  }
  return pageOf(rows, null);
}
