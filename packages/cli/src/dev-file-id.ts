// Which file or directory a path or a descriptor reaches, whatever it is called: a symlink, a bind
// mount and a project that moved are the same one, and a copy never is.

// why: Bun has no stat of a directory or of a descriptor, and the askers are synchronous.
import { fstatSync, statSync } from 'node:fs';

/** `undefined` where nothing is. A file held open keeps its number, so no later one can have it. */
export function fileId(at: string | number): string | undefined {
  try {
    const { dev, ino } =
      typeof at === 'number' ? fstatSync(at, { bigint: true }) : statSync(at, { bigint: true });
    return `${String(dev)}:${String(ino)}`;
  } catch {
    return undefined;
  }
}
