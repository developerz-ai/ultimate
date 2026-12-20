// The kustomize emit's writes, each proven inside the emit directory first — lexically and through
// every symlink on the way — and each onto a file of its own. `Bun.write` follows a link, so a linked
// `base/` or file would overwrite whatever it points at; every path is checked before a byte lands.

// why: Bun has no lstat or realpath primitive; only `realpath` answers where a link really points.
import { lstat, realpath } from 'node:fs/promises';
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
 * Every file, once each one lands inside `dir`'s real path, is no link itself and shares its real
 * path with no other; none written while one does not.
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
    const linked = await lstat(target).then(
      (found) => found.isSymbolicLink(),
      () => false,
    );
    const escapes =
      base === undefined || real === undefined || real === base || !inside(base, real);
    if (escapes || linked || seen.has(real)) {
      throw new ScaffoldPathEscapeError({
        path: file.path,
        dir,
        fix: `find ${quoteArg(dir)} -type l   # remove each symlink it lists, then re-run: x deploy --method kustomize --json`,
      });
    }
    seen.add(real);
    planned.push({ target, contents: file.contents });
  }
  for (const { target, contents } of planned) await Bun.write(target, contents);
}
