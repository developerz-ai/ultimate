// The kustomize emit's writes, each proven inside the emit directory first — lexically and through
// every symlink on the way — and each onto a file of its own, landed by rename. `Bun.write` writes
// through a symlink and into a hard-linked inode; a rename replaces the name and neither.

// why: Bun has no lstat, realpath, rename or rm primitive; only `realpath` answers where a link
// points, and only a `rename` replaces a name without writing into the inode behind it.
import { lstat, realpath, rename, rm } from 'node:fs/promises';
// why: Bun exposes no path primitives; containment is decided on resolved paths.
import { basename, dirname, join, resolve, sep } from 'node:path';
import { ScaffoldPathEscapeError } from './errors';
import { quoteArg } from './shell-quote';

const inside = (base: string, target: string): boolean =>
  target === base || target.startsWith(`${base}${sep}`);

/** Nothing at this path (or a file where a directory was named): keep walking up. */
const absent = (error: unknown): boolean => {
  const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/**
 * Where `path` really lands: its deepest existing component resolved through every link, the
 * missing rest appended. A dangling link resolves nowhere, so it is `undefined`, never followed.
 */
async function landing(path: string): Promise<string | undefined> {
  const missing: string[] = [];
  for (let probe = resolve(path); ; probe = dirname(probe)) {
    const exists = await lstat(probe).then(
      () => true,
      (error: unknown) => (absent(error) ? false : Promise.reject(error)),
    );
    if (exists) {
      const real = await realpath(probe).catch(() => undefined);
      return real === undefined ? undefined : join(real, ...missing.reverse());
    }
    // The filesystem root always exists, so this walk ends; the guard keeps it from spinning.
    if (dirname(probe) === probe) return join(probe, ...missing.reverse());
    missing.push(basename(probe));
  }
}

/**
 * Every file, once each one lands inside `dir`'s real path, is no symlink itself and shares its
 * real path and inode with no other; none written while one does not.
 */
export async function writeContained(
  dir: string,
  files: readonly { readonly path: string; readonly contents: string | Uint8Array }[],
): Promise<void> {
  const base = await landing(dir);
  const planned: { readonly target: string; readonly contents: string | Uint8Array }[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const target = resolve(dir, file.path);
    const real = await landing(target);
    // A generated file that is itself a link lands on another file — the operator's, or a second
    // generated one, whose write it would then overwrite. Two paths one real file: the same.
    const found = await lstat(target).catch(() => undefined);
    // Two generated names on one inode (hard links): the same file twice, under different paths.
    const inode = found === undefined ? undefined : `${found.dev}:${found.ino}`;
    if (
      base === undefined ||
      real === undefined ||
      real === base ||
      !inside(base, real) ||
      found?.isSymbolicLink() === true ||
      seen.has(real) ||
      (inode !== undefined && seen.has(inode))
    ) {
      throw new ScaffoldPathEscapeError({
        path: file.path,
        dir,
        fix: `find ${quoteArg(dir)} -type l -o -type f -links +1   # remove each link it lists, then re-run: x deploy --method kustomize --json`,
      });
    }
    seen.add(real);
    if (inode !== undefined) seen.add(inode);
    planned.push({ target, contents: file.contents });
  }
  for (const { target, contents } of planned) await land(target, contents);
}

/**
 * `contents` at `target` by rename: written beside it under a unique name first. A hard link the
 * target shared keeps its own bytes, and a crash leaves the old file or the new one, never half.
 */
async function land(target: string, contents: string | Uint8Array): Promise<void> {
  const temp = `${target}.x-emit-${String(process.pid)}-${crypto.randomUUID()}.tmp`;
  await Bun.write(temp, contents);
  try {
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
