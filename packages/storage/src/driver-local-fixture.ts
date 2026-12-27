// Single responsibility: the refusals a local-disk test can stage — an unlink under a directory this
// process may not write, a look into one it may not enter, a path no process can follow — and the
// undo that lets the temp directory be removed after. A directory in the object's place is NOT one:
// that is an absent key.

// why: Bun has no `chmod` and no `symlink`; a closed parent is the portable POSIX refusal, and a link
// to itself is the one that root does not get past either.
import { symlinkSync } from 'node:fs';
import { chmod } from 'node:fs/promises';

/** Root ignores directory permissions, so under it the refusal cannot be staged at all. */
export const RUNS_AS_ROOT = process.getuid?.() === 0;

/**
 * Runs `run` with `<root>/<key>` present and its parent directory read-only — so the unlink is
 * refused with `EACCES`, the shape of a read-only mount — then makes it writable again.
 */
export async function withUndeletable<T>(
  root: string,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const path = `${root}/${key}`;
  const parent = path.slice(0, path.lastIndexOf('/'));
  await Bun.write(path, 'blocked');
  await chmod(parent, 0o555);
  try {
    return await run();
  } finally {
    await chmod(parent, 0o755);
  }
}

/** `run` while `<root>/<directory>` may be listed and not entered: every look inside is `EACCES`. */
export async function withUnenterable<T>(
  root: string,
  directory: string,
  run: () => Promise<T>,
): Promise<T> {
  await chmod(`${root}/${directory}`, 0o444);
  try {
    return await run();
  } finally {
    await chmod(`${root}/${directory}`, 0o755);
  }
}

/** A link to itself at `<root>/<key>`: something is there, and every look at it is `ELOOP`, for root too. */
export const linkToItself = (root: string, key: string): void =>
  symlinkSync(key.slice(key.lastIndexOf('/') + 1), `${root}/${key}`);
