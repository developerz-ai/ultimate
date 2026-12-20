// The kustomize emit's writes: each destination under the emit root with no symlink in any path
// component below it — checked at preflight and again just before the rename — and each onto a
// file of its own, landed by rename so a hard link is never written through. Modes are kept.

// why: Bun has no lstat, mkdir, rename, rm, chmod or exclusive-create primitive; only a `rename`
// replaces a name without writing into the inode behind it, and `wx` + a mode creates the temp
// file private and refuses a name something else already holds.
import { chmod, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
// why: Bun exposes no path primitives; containment is decided on resolved paths.
import { dirname, relative, resolve, sep } from 'node:path';
import { ScaffoldPathEscapeError } from './errors';
import { quoteArg } from './shell-quote';

type Stats = Awaited<ReturnType<typeof lstat>>;

/** Nothing at this path (or a file where a directory was named). */
const absent = (error: unknown): boolean => {
  const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
};
const lstatOrNone = (path: string): Promise<Stats | undefined> =>
  lstat(path).catch((error: unknown) => (absent(error) ? undefined : Promise.reject(error)));

const refusal = (dir: string, path: string): ScaffoldPathEscapeError =>
  new ScaffoldPathEscapeError({
    path,
    dir,
    fix: `find ${quoteArg(dir)} -type l -o -type f -links +1   # remove each link it lists, then re-run: x deploy --method kustomize --json`,
  });

/**
 * `path` under `dir`, lexically, with no symlink in any existing component between them — the
 * destination included. The emit root itself is the operator's choice and may be a link.
 * Returns the destination's own stats, or `undefined` when it does not exist yet.
 */
async function checkedPath(dir: string, path: string): Promise<Stats | undefined> {
  const root = resolve(dir);
  const target = resolve(root, path);
  const parts = relative(root, target).split(sep); // native-path: split on the host separator and lstat'ed, never printed
  if (target === root || !target.startsWith(`${root}${sep}`) || parts.includes('..')) {
    throw refusal(dir, path);
  }
  let probe = root;
  let found: Stats | undefined;
  for (const part of parts) {
    probe = resolve(probe, part);
    found = await lstatOrNone(probe);
    if (found === undefined) return undefined; // the rest is created below a checked parent
    if (found.isSymbolicLink()) throw refusal(dir, path);
  }
  return found;
}

/**
 * `contents` at `dir`/`path` by rename. The parents are re-checked for a link immediately before
 * the rename, and the temp file sits in that same directory, created 0600 and given `mode` only
 * once written: it is never readable by more than the file it replaces.
 */
export async function landChecked(
  dir: string,
  path: string,
  contents: string | Uint8Array,
  mode: number,
): Promise<void> {
  const target = resolve(dir, path);
  await checkedPath(dir, dirname(path) === '.' ? path : dirname(path));
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.x-emit-${String(process.pid)}-${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temp, contents, { mode: 0o600, flag: 'wx' });
    await chmod(temp, mode);
    // The bound: a link swapped in after this check and before the rename is not caught —
    // a writer inside the operator's own --emit directory, which no CLI run can defend against.
    await checkedPath(dir, path);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * Every file, once each one is under `dir` with no link on its way and shares its inode with no
 * other; none written while one does not. A replaced file keeps its mode; a new one gets the
 * umask's default, as any file the operator's own tools create.
 */
export async function writeContained(
  dir: string,
  files: readonly { readonly path: string; readonly contents: string | Uint8Array }[],
): Promise<void> {
  const fresh = 0o666 & ~process.umask();
  const planned: { readonly path: string; readonly contents: string | Uint8Array; mode: number }[] =
    [];
  const seen = new Set<string>();
  for (const file of files) {
    const found = await checkedPath(dir, file.path);
    // Two generated names on one inode (hard links): the same file twice, under different paths.
    const inode = found === undefined ? undefined : `${found.dev}:${found.ino}`;
    if (inode !== undefined && seen.has(inode)) throw refusal(dir, file.path);
    if (inode !== undefined) seen.add(inode);
    planned.push({
      path: file.path,
      contents: file.contents,
      mode: found === undefined ? fresh : Number(found.mode) & 0o777,
    });
  }
  for (const file of planned) await landChecked(dir, file.path, file.contents, file.mode);
}
