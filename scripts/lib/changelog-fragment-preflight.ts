// The release's first act on `.changes/`, before any file moves: what refuses a fragment (unread,
// untracked, not the blob git holds, or one this user could not remove after the bump) and the
// committed text each verified one folds as. `changelog-fragment-release.ts` is the second act.

// why: Bun has no access check, no temp directory, no rmdir.
import { accessSync, constants, mkdirSync, rmdirSync, type Stats } from 'node:fs';
import {
  CHANGES_DIR,
  errorCode,
  type Fragment,
  fragmentFindings,
  lstatSafe,
} from './changelog-fragments';
import type { Finding } from './log';

/** How a git command is run: `run`'s shape, so the release's scripted runner answers it. */
type Git = (
  command: readonly string[],
  options: { readonly cwd: string; readonly stdin?: string },
) => Promise<{ readonly ok: boolean; readonly output: string }>;

/** Git's object id for `text`'s bytes as a blob: what `ls-files -s` names for its committed copy. */
export function blobId(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const hasher = new Bun.CryptoHasher('sha1');
  hasher.update(`blob ${String(bytes.length)}\0`);
  hasher.update(bytes);
  return hasher.digest('hex');
}

/**
 * `ls-files -z -s` records, `<mode> <id> <stage>\t<path>`: each path's indexed blob id. Dot-all:
 * a path may hold a line break, and only the NUL ends a record.
 */
const indexedIds = (output: string): ReadonlyMap<string, string> =>
  new Map(
    output.split('\0').flatMap((record) => {
      const match = /^\d+ ([0-9a-f]+) \d+\t(.+)$/s.exec(record);
      return match === null ? [] : [[match[2] ?? '', match[1] ?? ''] as const];
    }),
  );

/**
 * The committed text of `fragment`, when the text read from disk is the blob git indexed for it: by
 * its bytes, or else by git's clean conversion of those same bytes, fed on stdin under the note's
 * path (a `text eol=crlf` checkout holds CRLF over an LF blob), whose indexed text is then read
 * back from git. Never the live file: the verdict and what cleanup compares are one snapshot.
 */
async function committedText(
  root: string,
  fragment: Fragment,
  id: string,
  git: Git,
): Promise<string | undefined> {
  if (blobId(fragment.text) === id) return fragment.text;
  const hashed = await git(['git', 'hash-object', '--stdin', `--path=${fragment.path}`], {
    cwd: root,
    stdin: fragment.text,
  });
  if (!hashed.ok || hashed.output.trim() !== id) return undefined;
  const blob = await git(['git', 'cat-file', 'blob', id], { cwd: root });
  return blob.ok ? blob.output : undefined;
}

export interface FragmentCheck {
  readonly findings: readonly Finding[];
  /** Each fragment with git's committed text: what the release folds, never the bytes on disk. */
  readonly verified: readonly Fragment[];
}

const refusalFinding = (path: string, cause: string, fix: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause,
  fix,
  at: path,
});

/** The sticky bit: in such a directory only an entry's owner, the directory's or root removes it. */
const STICKY = 0o1000;

/**
 * Each entry of a sticky `parent` that `uid` could not move out after the bump: one it does not own,
 * in a directory it does not own. Write access alone says nothing there, so this is asked apart.
 */
export function stickyRefusals(
  parent: Pick<Stats, 'mode' | 'uid'>,
  entries: readonly (readonly [string, Pick<Stats, 'uid'>])[],
  uid: number,
): readonly Finding[] {
  if ((parent.mode & STICKY) === 0 || uid === 0 || parent.uid === uid) return [];
  return entries
    .filter(([, entry]) => entry.uid !== uid)
    .map(([path]) =>
      refusalFinding(
        path,
        `${path} is owned by another user in a sticky directory this user does not own, so the release could not remove it after the bump`,
        'ls -ln . .changes   # run the release as the owner of the note the cause names, or chown it, then run it again',
      ),
    );
}

export interface RefusalOptions {
  /** Whose release this is; none where POSIX ownership does not apply (Windows). */
  readonly uid?: number | undefined;
}

/**
 * What stops a release from promoting `fragments`, all before a file moves: each one the fold
 * cannot read; each one git does not track, or whose file is not its indexed blob (an ignored
 * note, or a local edit `assume-unchanged` hides from a clean status, would be published from this
 * machine alone); and a `.changes/` or note this user could not clean up after the bump. No git is
 * asked, and nothing checked, when there is no fragment.
 */
export async function fragmentRefusals(
  root: string,
  fragments: readonly Fragment[],
  git: Git,
  options: RefusalOptions = {
    uid: process.platform === 'win32' ? undefined : process.getuid?.(),
  },
): Promise<FragmentCheck> {
  const invalid = fragmentFindings(fragments);
  if (fragments.length === 0) return { findings: invalid, verified: [] };
  // NUL-delimited and untrimmed: git quotes a path with a non-ASCII byte in its line output.
  const listed = await git(['git', 'ls-files', '-z', '-s', '--', CHANGES_DIR], { cwd: root });
  const indexed = listed.ok ? indexedIds(listed.output) : new Map<string, string>();
  const untracked: Fragment[] = [];
  const edited: Fragment[] = [];
  const verified: Fragment[] = [];
  for (const one of fragments) {
    const id = indexed.get(one.path);
    if (one.unreadable !== undefined) continue;
    if (id === undefined) {
      untracked.push(one);
      continue;
    }
    // One fragment at a time: a CRLF checkout asks git twice per note, and a release has a few.
    const text = await committedText(root, one, id, git);
    if (text === undefined) edited.push(one);
    else verified.push({ path: one.path, text });
  }
  const writable = [root, `${root}/${CHANGES_DIR}`].every((dir) => {
    try {
      accessSync(dir, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  });
  const findings = [
    ...invalid,
    ...untracked.map((one) =>
      refusalFinding(
        one.path,
        `${one.path} is not tracked by git, so the release would publish a note no commit holds and then delete it`,
        'git status --ignored -- .changes   # commit the fragment the cause names, or delete it, then run the release again',
      ),
    ),
    ...edited.map((one) =>
      refusalFinding(
        one.path,
        `${one.path} on disk is not the blob git holds for it (a local edit, perhaps hidden by assume-unchanged), so the release would publish text no commit holds`,
        'git ls-files -v -- .changes   # lowercase h marks assume-unchanged; commit the edit or restore the file, then run the release again',
      ),
    ),
    ...(writable
      ? []
      : [
          refusalFinding(
            CHANGES_DIR,
            '.changes/ or the directory holding it is not writable by this user, so the release could not remove the fragments it promotes',
            'ls -ld . .changes   # make both writable for the user running the release, then run it again',
          ),
        ]),
    ...(options.uid === undefined ? [] : ownershipRefusals(root, verified, options.uid)),
  ];
  return { findings, verified };
}

/**
 * The sticky-directory check over what the release moves: `.changes/` out of the root (the claim),
 * then each verified note out of `.changes/`. An entry gone since the read is the read's to name.
 */
function ownershipRefusals(
  root: string,
  verified: readonly Fragment[],
  uid: number,
): readonly Finding[] {
  const top = lstatSafe(root);
  const dir = lstatSafe(`${root}/${CHANGES_DIR}`);
  if (top === undefined || dir === undefined) return [];
  const notes = verified.flatMap((one) => {
    const entry = lstatSafe(`${root}/${one.path}`);
    return entry === undefined ? [] : [[one.path, entry] as const];
  });
  return [...stickyRefusals(top, [[CHANGES_DIR, dir]], uid), ...stickyRefusals(dir, notes, uid)];
}

/** Where a release keeps the notes it promotes, or why it cannot: made before a file is stamped. */
export type FragmentArchive =
  | { readonly path: string; readonly findings?: undefined }
  | { readonly path?: undefined; readonly findings: readonly Finding[] };

/**
 * A fresh `.changes.released-v<version>-XXXXXX` at the root, on `.changes/`'s own filesystem, so
 * cleanup moves each promoted note there by rename (never a copy, which an editor's open descriptor
 * would not follow). Made before the bump stamps a file: a release that cannot keep its notes does
 * not start. Git ignores the name; the release prints it for the maintainer to delete.
 */
export function reserveArchive(root: string, version: string): FragmentArchive {
  const refused = (why: string): FragmentArchive => ({
    findings: [
      refusalFinding(
        CHANGES_DIR,
        `the release could not keep the fragments it promotes: ${why}, so it would strand them after the bump`,
        'ls -ld . .changes   # make the root writable and .changes/ a plain directory on its filesystem, then run the release again',
      ),
    ],
  });
  // A name of its own, made exclusively: `mkdirSync` fails on one already there, never reuses it.
  const path = `${root}/${CHANGES_DIR}.released-v${version}-${String(process.pid)}-${String(Date.now())}`;
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    return refused(`${CHANGES_DIR}.released-v${version}-* was not made (${errorCode(error)})`);
  }
  const made = lstatSafe(path);
  const notes = lstatSafe(`${root}/${CHANGES_DIR}`);
  if (made?.isDirectory() === true && notes !== undefined && made.dev === notes.dev)
    return { path };
  try {
    rmdirSync(path);
  } catch {
    // Empty, and named in the refusal: nothing is lost if it stays.
  }
  return refused(`${path} is not on the filesystem ${CHANGES_DIR}/ is on`);
}
