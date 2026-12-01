// The release's last act on `.changes/`, after the bump: what it promoted leaves the tree into a
// recoverable copy, never deleted, never moved through a link or a directory swapped since it was
// checked, never over a note written meanwhile, and never with a throw. The checks before any file
// moves are `changelog-fragment-preflight.ts`.

// why: Bun has no atomic rename, no link calls (the no-clobber move), no chmod or chown.
import {
  chmodSync,
  chownSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { CHANGES_DIR, errorCode, type Fragment, lstatSafe, refusalOf } from './changelog-fragments';
import type { Finding } from './log';

/** Where the release holds `.changes/` while it removes what it promoted: beside it, by this pid. */
const claimOf = (root: string): string => `${root}/${CHANGES_DIR}.releasing-${String(process.pid)}`;

export interface RemoveOptions {
  /** Runs once `.changes/` is claimed: where a test stands to act as an editor would, mid-cleanup. */
  readonly afterClaim?: () => void | Promise<void>;
  /** Runs before each move, ahead of its re-check: where a test swaps a directory for a link. */
  readonly beforeMove?: (from: string) => void | Promise<void>;
}

export interface FragmentCleanup {
  readonly findings: readonly Finding[];
  /** The directory the promoted fragments were moved into; none when nothing was moved. */
  readonly keptIn: string | undefined;
  readonly moved: number;
}

/**
 * A real directory as first seen. Node has no `openat`, so no handle can be held: each step inside
 * one re-reads the path and goes on only while it is this same directory, never a link.
 */
interface Pin {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly gid: number;
}

const pinOf = (path: string): Pin | undefined => {
  const entry = lstatSafe(path);
  if (entry === undefined || refusalOf(entry) !== undefined) return undefined;
  return { path, dev: entry.dev, ino: entry.ino, mode: entry.mode, gid: entry.gid };
};

const stillPinned = (...pins: readonly Pin[]): boolean =>
  pins.every((pin) => {
    const now = pinOf(pin.path);
    return now !== undefined && now.dev === pin.dev && now.ino === pin.ino;
  });

const textOf = async (path: string): Promise<string | undefined> => {
  try {
    return await Bun.file(path).text();
  } catch {
    return undefined;
  }
};

/**
 * The release's last changelog act: the fragments it promoted leave `.changes/` for `keepIn`, the
 * empty directory `reserveArchive` made before the bump, on the same filesystem. Moved, not deleted: an
 * editor that opened a note before the claim and saves through its descriptor writes into that copy,
 * which survives. `.changes/` is first CLAIMED — renamed, one atomic step, to a name only this run
 * uses — so an editor saving a note mid-cleanup writes into a fresh `.changes/` this run never takes
 * from, and a `.changes` swapped for a link is moved as the link and restored untouched. In the
 * claim, a fragment whose text is still the text read is moved out; what is left goes back without
 * overwriting anything (`restoreClaim`). Nothing here throws: a refused step is a finding too.
 */
export async function removeFragments(
  root: string,
  fragments: readonly Fragment[],
  keepIn: string,
  options: RemoveOptions = {},
): Promise<FragmentCleanup> {
  const promoted = fragments.filter((one) => one.unreadable === undefined);
  const copies = pinOf(keepIn);
  if (copies === undefined) {
    const why = `could not be moved out: ${keepIn} is not the directory the release made`;
    return { findings: [keptFinding(CHANGES_DIR, why)], keptIn: undefined, moved: 0 };
  }
  const done = (findings: readonly Finding[], moved: number): FragmentCleanup => {
    // An empty copy directory is no record: taken when nothing went in, and left when anything did.
    if (moved === 0) removeEmpty(copies);
    return { findings, keptIn: moved > 0 ? copies.path : undefined, moved };
  };
  if (promoted.length === 0) return done([], 0);
  const claim = claimOf(root);
  try {
    renameSync(`${root}/${CHANGES_DIR}`, claim);
  } catch (error) {
    return done([keptFinding(CHANGES_DIR, `could not be claimed (${errorCode(error)})`)], 0);
  }
  const pin = pinOf(claim);
  if (pin === undefined) {
    if (lstatSafe(claim) === undefined) return done([], 0);
    const back = moveNoClobber(claim, `${root}/${CHANGES_DIR}`, claim, CHANGES_DIR);
    return done(
      [keptFinding(CHANGES_DIR, 'is no longer the directory the release read'), ...back],
      0,
    );
  }
  await options.afterClaim?.();
  const kept: Finding[] = [];
  let moved = 0;
  for (const fragment of promoted) {
    const name = fragment.path.slice(CHANGES_DIR.length + 1);
    const at = `${claim}/${name}`;
    if (!stillPinned(pin)) return done([...kept, replacedFinding(claim)], moved);
    const entry = lstatSafe(at);
    if (entry === undefined) continue;
    const same = refusalOf(entry, 'file') === undefined && (await textOf(at)) === fragment.text;
    if (!same) {
      kept.push(keptFinding(fragment.path, 'changed while the release ran'));
      continue;
    }
    await options.beforeMove?.(at);
    if (!stillPinned(pin, copies)) return done([...kept, replacedFinding(claim)], moved);
    const copy = `${copies.path}/${name}`;
    try {
      // Into a directory this run made: no name there to overwrite.
      renameSync(at, copy);
      moved += 1;
    } catch (error) {
      kept.push(keptFinding(fragment.path, `could not be moved out (${errorCode(error)})`));
      continue;
    }
    // A save that landed between the read and the move is in the copy: it goes back, and is said.
    if ((await textOf(copy)) !== fragment.text) {
      moved -= 1;
      kept.push(keptFinding(fragment.path, 'changed while the release ran'));
      kept.push(
        ...(stillPinned(pin)
          ? moveNoClobber(copy, at, copies.path, fragment.path)
          : [strandedFinding(fragment.path, copies.path, 'the claim was replaced')]),
      );
    }
  }
  return done([...kept, ...(await restoreClaim(root, pin, options))], moved);
}

/**
 * What is left in the claim goes back under `.changes/`, beside anything written there meanwhile:
 * each entry moved without overwriting, so a note saved since the claim always survives, and a
 * name both hold leaves the release's copy in the claim, named. A `.changes/` this run recreates is
 * owner-only, and takes the claim's mode only once it holds the claim's group. A `.changes/` that
 * grants more than the claim did gets nothing: the leftovers stay in the claim, named. Never throws.
 */
async function restoreClaim(
  root: string,
  claim: Pin,
  options: RemoveOptions,
): Promise<readonly Finding[]> {
  let left: string[];
  try {
    if (!stillPinned(claim)) return [replacedFinding(claim.path)];
    left = readdirSync(claim.path);
  } catch (error) {
    const why = `the claim could not be listed (${errorCode(error)})`;
    return [strandedFinding(CHANGES_DIR, claim.path, why)];
  }
  if (left.length === 0) return removeEmpty(claim);
  const dir = `${root}/${CHANGES_DIR}`;
  try {
    // Owner-only until it is ours, checked and in the claim's group; then the claim's own mode.
    mkdirSync(dir, { mode: 0o700 });
    const made = pinOf(dir);
    if (made !== undefined) chmodSync(dir, restoredMode(claim, inGroup(made, claim.gid)));
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      const why = `it could not be recreated (${errorCode(error)})`;
      return [strandedFinding(CHANGES_DIR, claim.path, why)];
    }
  }
  const dest = pinOf(dir);
  if (dest === undefined) {
    const now = lstatSafe(dir);
    const refused = now === undefined ? 'it is gone' : refusalOf(now);
    const why = `it was replaced during the release: ${refused ?? 'it is gone'}`;
    return [strandedFinding(CHANGES_DIR, claim.path, why)];
  }
  if (widens(claim, dest)) {
    const why = `${CHANGES_DIR}/ now grants more access than the one claimed (mode ${octal(dest.mode)}, group ${String(dest.gid)}; it was ${octal(claim.mode)}, group ${String(claim.gid)})`;
    return [strandedFinding(CHANGES_DIR, claim.path, why)];
  }
  const stranded: Finding[] = [];
  for (const name of left) {
    const from = `${claim.path}/${name}`;
    await options.beforeMove?.(from);
    if (!stillPinned(claim)) return [...stranded, replacedFinding(claim.path)];
    if (!stillPinned(dest)) {
      const why = 'it was replaced during the release';
      return [...stranded, strandedFinding(CHANGES_DIR, claim.path, why)];
    }
    stranded.push(...moveNoClobber(from, `${dir}/${name}`, claim.path, `${CHANGES_DIR}/${name}`));
  }
  return stranded.length > 0 ? stranded : removeEmpty(claim);
}

/** `dir` given `gid`, when this user may: the group a recreated `.changes/` widens access to. */
function inGroup(dir: Pin, gid: number): boolean {
  if (dir.gid === gid) return true;
  try {
    chownSync(dir.path, -1, gid);
  } catch {
    // Not a member of that group (or no POSIX groups): `restoredMode` keeps it owner-only.
    return false;
  }
  return stillPinned(dir) && lstatSafe(dir.path)?.gid === gid;
}

/** The claim's mode for a recreated `.changes/` in the claim's group; owner-only in any other. */
export const restoredMode = (claim: Pick<Pin, 'mode'>, sameGroup: boolean): number =>
  sameGroup ? claim.mode & 0o7777 : 0o700;

/** `dest` lets someone in whom the claim did not: a group or other bit it lacked, or another group. */
export const widens = (
  claim: Pick<Pin, 'mode' | 'gid'>,
  dest: Pick<Pin, 'mode' | 'gid'>,
): boolean =>
  (dest.mode & ~claim.mode & 0o077) !== 0 || (dest.gid !== claim.gid && (dest.mode & 0o070) !== 0);

const octal = (mode: number): string => `0${(mode & 0o7777).toString(8)}`;

/** rmdir, never a recursive remove: it can only take the claim when nothing is left in it. */
function removeEmpty(claim: Pin): readonly Finding[] {
  try {
    if (!stillPinned(claim)) return [replacedFinding(claim.path)];
    rmdirSync(claim.path);
    return [];
  } catch (error) {
    const why = `the empty claim stayed (${errorCode(error)})`;
    return [strandedFinding(CHANGES_DIR, claim.path, why)];
  }
}

/**
 * `from` to `to`, never over what is there, each kind in one step that fails when `to` exists: a
 * file is hard-linked then unlinked, a symbolic link recreated (never followed) then unlinked, a
 * directory renamed (which replaces only an empty directory). A refusal leaves `from` where it was
 * (`holder`) and names it as `at`.
 */
function moveNoClobber(from: string, to: string, holder: string, at: string): readonly Finding[] {
  try {
    const entry = lstatSafe(from);
    if (entry?.isDirectory() === true) renameSync(from, to);
    else {
      if (entry?.isSymbolicLink() === true) symlinkSync(readlinkSync(from), to);
      else linkSync(from, to);
      rmSync(from);
    }
    return [];
  } catch (error) {
    const code = errorCode(error);
    const why = ['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(code)
      ? 'it was written again during the release'
      : `it could not be restored (${code})`;
    return [strandedFinding(at, holder, why)];
  }
}

const keptFinding = (path: string, why: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause: `${path} ${why}, so it was kept: the release notes hold the text read before it changed`,
  fix: 'git diff -- .changes   # carry the edit into the release file the bump wrote, then delete the fragment',
  at: path,
});

const strandedFinding = (path: string, holder: string, why: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause: `${path} was not put back: ${why}, so the release's copy stays in ${holder}`,
  fix: 'ls -la .changes .changes.releasing-*   # keep the note you meant in .changes/, then delete the claim the cause names',
  at: path,
});

const replacedFinding = (claim: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause: `${claim} is no longer the directory the release claimed (replaced, or a link now), so cleanup stopped and moved nothing more`,
  fix: 'ls -la . .changes .changes.releasing-*   # find what replaced the claim; the fragments not yet moved are where the cause names',
  at: CHANGES_DIR,
});
