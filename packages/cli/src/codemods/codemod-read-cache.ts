// A codemod pass's reads and globs, answered once: a pass that asks the same question per item
// (every fork's importers walk the whole app) reads each file once, and its own edits stay seen.

import type { CodemodApp } from './codemod';

export function readCache(app: CodemodApp): CodemodApp {
  const reads = new Map<string, Promise<string | undefined>>();
  const globs = new Map<string, Promise<readonly string[]>>();
  const once = <T>(cache: Map<string, Promise<T>>, key: string, ask: () => Promise<T>) => {
    const held = cache.get(key);
    if (held !== undefined) return held;
    const asked = ask();
    cache.set(key, asked);
    return asked;
  };
  return {
    root: app.root,
    read: (path) => once(reads, path, () => app.read(path)),
    glob: (pattern) => once(globs, pattern, () => app.glob(pattern)),
    exists: async (path) =>
      reads.has(path) ? (await reads.get(path)) !== undefined : app.exists(path),
    write: async (path, source, like) => {
      await app.write(path, source, like);
      reads.set(path, Promise.resolve(source));
      // A new file may match any pattern: every glob is asked again.
      globs.clear();
    },
    remove: async (path) => {
      await app.remove(path);
      reads.set(path, Promise.resolve(undefined));
      for (const [pattern, found] of globs) {
        globs.set(
          pattern,
          found.then((paths) => paths.filter((one) => one !== path)),
        );
      }
    },
  };
}
