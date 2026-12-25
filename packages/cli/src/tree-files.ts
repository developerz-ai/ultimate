// Every file under a root, one directory at a time. `Bun.Glob.scan` opens the directories it is told
// to ignore too, and throws `ENOENT` for all of them when another process deletes one between the
// listing that named it and the read: a neighbour's fixture, `x dev`'s `.x/`, a build under `dist/`.

// why: Bun has no directory listing of its own that says what each entry is.
import { readdirSync } from 'node:fs';
// why: Bun ships no path API: `join` builds the host-separator path of each directory.
import { join } from 'node:path';
import { stringField } from '@ultimat3/core';

/** What reading a directory answers once somebody deleted it, or put a file in its place. */
const GONE = new Set(['ENOENT', 'ENOTDIR']);

/**
 * The files under `root`, POSIX and relative to it, in no order. `skips` is asked with each
 * directory's path before it is opened, a trailing `/` on it; a link is followed by neither its name
 * nor its target. A directory that is gone by the time it is read holds no file. Any other refusal,
 * and a `root` that is not there, throws: unread is not empty.
 */
export function* treeFiles(
  root: string,
  skips: (directory: string) => boolean,
  from = '',
): Generator<string> {
  for (const entry of entriesOf(join(root, from), from !== '')) {
    const path = `${from}${entry.name}`;
    if (entry.isFile()) yield path;
    else if (entry.isDirectory() && !skips(`${path}/`)) yield* treeFiles(root, skips, `${path}/`);
  }
}

const entriesOf = (directory: string, mayBeGone: boolean) => {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (mayBeGone && GONE.has(stringField(error, 'code') ?? '')) return [];
    throw error;
  }
};
