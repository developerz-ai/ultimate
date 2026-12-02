// Single responsibility: a declaration site — a stack FRAME `@ultimat3/policy` recorded for a
// `defineRoles()` or `definePermissions()` call — reduced to the file it names, absolute or
// app-root-relative. Both `policy` step questions key their findings by it.

// why: Bun ships no path API, and `posix.relative` is what turns a frame's absolute path into the
// app-root-relative one every finding is keyed by — on POSIX-normalised input, so a Windows frame
// and root compare the same way on every host.
import { posix } from 'node:path';

const SOURCE_EXTENSION = /\.[cm]?tsx?$/;
const isPathStart = (text: string, at: number): boolean => {
  const c = text[at];
  if (c === '/' || c === '\\') return true;
  return /[A-Za-z]/.test(c ?? '') && text[at + 1] === ':' && /[\\/]/.test(text[at + 2] ?? '');
};

/**
 * The absolute source path a frame names, exactly as written, or `undefined`. The location is the
 * END of a frame — `at fn (<path>:<line>:<col>)` or `at <path>:<line>:<col>` — so the closing
 * `)`, the `:line:col` and the trailing space are peeled off the end, and the path starts at the
 * FIRST place one can start: the text's start or after a space or `(`, so a `(` INSIDE the path
 * (`/srv/shop (copy)/`) is part of it, and a drive letter (`C:\…`) is a path start too. One pass
 * each way: this reads a stack's text, and a backtracking pattern over it was quadratic.
 */
export function frameFile(frame: string): string | undefined {
  const site = frame.trimEnd();
  const lineStart =
    Math.max(
      site.lastIndexOf('\n'),
      site.lastIndexOf('\r'),
      site.lastIndexOf('\u2028'),
      site.lastIndexOf('\u2029'),
    ) + 1;
  let end = site.length;
  if (site[end - 1] === ')') end -= 1;
  for (let groups = 0; groups < 2; groups += 1) {
    let digits = end;
    while (digits > lineStart && /\d/.test(site[digits - 1] ?? '')) digits -= 1;
    if (digits === end || site[digits - 1] !== ':') break;
    end = digits - 1;
  }
  for (let at = lineStart; at < end; at += 1) {
    const before = site[at - 1];
    const startsHere = at === lineStart || before === '(' || /\s/.test(before ?? '');
    if (startsHere && isPathStart(site, at)) {
      const path = site.slice(at, end);
      return SOURCE_EXTENSION.test(path) ? path : undefined;
    }
  }
  return undefined;
}

/**
 * `\` → `/`, and a drive letter rooted like a POSIX path with its case folded (`C:\a` → `/c:/a`):
 * `@ultimat3/policy`'s `declaration-site.ts` compares frames `/`-normalised for the same reason —
 * on Windows neither a frame nor a root holds a `/`, and a shell spells the drive either way.
 */
const comparable = (path: string): string => {
  const slashed = path.replaceAll('\\', '/');
  const drive = /^([A-Za-z]):\//.exec(slashed);
  return drive === null ? slashed : `/${(drive[1] ?? '').toLowerCase()}:${slashed.slice(2)}`;
};

/** `file` relative to `root`, `/`-separated, whichever OS printed either of them. */
export const rootRelative = (root: string, file: string): string =>
  posix.relative(comparable(root), comparable(file));

/**
 * The frame's file relative to the app root, or `undefined` outside it: a locator nobody can act on
 * is worse than none. The frame is the only place the declaring module's name exists by the time
 * the declaration runs.
 */
export function siteFile(root: string, site: string): string | undefined {
  const absolute = frameFile(site);
  if (absolute === undefined) return undefined;
  const rel = rootRelative(root, absolute);
  return rel.startsWith('..') || rel.length === 0 || rel.startsWith('/') ? undefined : rel;
}
