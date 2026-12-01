// The release's two acts on `.changes/`: before any file moves, what refuses a fragment (unread,
// untracked, or not the blob git holds) and the committed text each verified one folds as; after
// the bump, the removal of what it promoted, which never deletes through a link, never clobbers a
// note written meanwhile, and never throws.

// why: Bun has no atomic rename, no link calls (the no-clobber move), no access check, no delete.
import {
  accessSync,
  constants,
  linkSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import {
  CHANGES_DIR,
  errorCode,
  type Fragment,
  fragmentFindings,
  lstatSafe,
  refusalOf,
} from './changelog-fragments';
import type { Finding } from './log';

/** Where the release holds `.changes/` while it removes what it promoted: beside it, by this pid. */
const claimOf = (root: string): string => `${root}/${CHANGES_DIR}.releasing-${String(process.pid)}`;

export interface RemoveOptions {
  /** Runs once `.changes/` is claimed: where a test stands to act as an editor would, mid-cleanup. */
  readonly afterClaim?: () => void | Promise<void>;
}

/**
 * The release's last changelog act: the fragments it promoted are gone with it. `.changes/` is
 * first CLAIMED — renamed, one atomic step, to a name only this run uses — so nothing resolves the
 * path again between a check and a delete: a `.changes` swapped for a link is moved as the link
 * and restored untouched, and an editor saving a note mid-cleanup writes into a fresh `.changes/`
 * this run never deletes from. In the claim, a fragment whose text is still the text read is
 * removed; what is left goes back without overwriting anything (`restoreClaim`). Nothing here
 * throws: a step the filesystem refuses is a finding too.
 */
export async function removeFragments(
  root: string,
  fragments: readonly Fragment[],
  options: RemoveOptions = {},
): Promise<readonly Finding[]> {
  const promoted = fragments.filter((one) => one.unreadable === undefined);
  if (promoted.length === 0) return [];
  const claim = claimOf(root);
  try {
    renameSync(`${root}/${CHANGES_DIR}`, claim);
  } catch (error) {
    return [keptFinding(CHANGES_DIR, `could not be claimed for cleanup (${errorCode(error)})`)];
  }
  await options.afterClaim?.();
  const claimed = lstatSafe(claim);
  if (claimed === undefined) return [];
  if (refusalOf(claimed) !== undefined) {
    const back = moveNoClobber(claim, `${root}/${CHANGES_DIR}`, claim, CHANGES_DIR);
    return [keptFinding(CHANGES_DIR, 'is no longer the directory the release read'), ...back];
  }
  const kept: Finding[] = [];
  for (const fragment of promoted) {
    const at = `${claim}/${fragment.path.slice(CHANGES_DIR.length + 1)}`;
    const entry = lstatSafe(at);
    if (entry === undefined) continue;
    let same = false;
    try {
      same =
        refusalOf(entry, 'file') === undefined && (await Bun.file(at).text()) === fragment.text;
      if (same) rmSync(at);
    } catch (error) {
      kept.push(keptFinding(fragment.path, `could not be removed (${errorCode(error)})`));
      continue;
    }
    if (!same) kept.push(keptFinding(fragment.path, 'changed while the release ran'));
  }
  return [...kept, ...restoreClaim(root, claim)];
}

/**
 * What is left in the claim goes back under `.changes/`, beside anything written there meanwhile:
 * each entry moved without overwriting, so a note saved since the claim always survives, and a
 * name both hold leaves the release's copy in the claim, named. Never throws.
 */
function restoreClaim(root: string, claim: string): readonly Finding[] {
  let left: string[];
  try {
    left = readdirSync(claim);
  } catch (error) {
    return [
      strandedFinding(CHANGES_DIR, claim, `the claim could not be listed (${errorCode(error)})`),
    ];
  }
  const dir = `${root}/${CHANGES_DIR}`;
  if (left.length > 0) {
    try {
      mkdirSync(dir);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        return [
          strandedFinding(CHANGES_DIR, claim, `it could not be recreated (${errorCode(error)})`),
        ];
      }
    }
    const now = lstatSafe(dir);
    const refused = now === undefined ? 'it is gone' : refusalOf(now);
    if (refused !== undefined) {
      return [
        strandedFinding(CHANGES_DIR, claim, `it was replaced during the release: ${refused}`),
      ];
    }
  }
  const stranded = left.flatMap((name) =>
    moveNoClobber(`${claim}/${name}`, `${dir}/${name}`, claim, `${CHANGES_DIR}/${name}`),
  );
  if (stranded.length > 0) return stranded;
  try {
    // rmdir, never a recursive remove: it can only take the claim when nothing is left in it.
    rmdirSync(claim);
    return [];
  } catch (error) {
    return [strandedFinding(CHANGES_DIR, claim, `the empty claim stayed (${errorCode(error)})`)];
  }
}

/**
 * `from` to `to`, never over what is there, each kind in one step that fails when `to` exists: a
 * file is hard-linked then unlinked, a symbolic link recreated (never followed) then unlinked, a
 * directory renamed (which replaces only an empty directory). A refusal leaves `from` in the claim
 * and names it as `at`.
 */
function moveNoClobber(from: string, to: string, claim: string, at: string): readonly Finding[] {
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
    return [strandedFinding(at, claim, why)];
  }
}

const keptFinding = (path: string, why: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause: `${path} ${why}, so it was kept: the release notes hold the text read before it changed`,
  fix: 'git diff -- .changes   # carry the edit into the release file the bump wrote, then delete the fragment',
  at: path,
});

const strandedFinding = (path: string, claim: string, why: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause: `${path} was not put back: ${why}, so the release's copy stays in ${claim}`,
  fix: 'ls -la .changes .changes.releasing-*   # keep the note you meant in .changes/, then delete the claim the cause names',
  at: path,
});

/** How a git command is run: `run`'s shape, so the release's scripted runner answers it. */
type Git = (
  command: readonly string[],
  options: { readonly cwd: string },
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
 * The committed text of `fragment`, when its file on disk is the blob git indexed for it: by its
 * bytes, or else by git's clean conversion of the file (a `text eol=crlf` checkout holds CRLF over
 * an LF blob), whose indexed text is then read back from git. None when they differ.
 */
async function committedText(
  root: string,
  fragment: Fragment,
  id: string,
  git: Git,
): Promise<string | undefined> {
  if (blobId(fragment.text) === id) return fragment.text;
  const hashed = await git(['git', 'hash-object', '--', fragment.path], { cwd: root });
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

/**
 * What stops a release from promoting `fragments`, all before a file moves: each one the fold
 * cannot read; each one git does not track, or whose file is not its indexed blob (an ignored
 * note, or a local edit `assume-unchanged` hides from a clean status, would be published from this
 * machine alone); and a `.changes/` this user could not clean up after the bump. No git is asked,
 * and nothing checked, when there is no fragment.
 */
export async function fragmentRefusals(
  root: string,
  fragments: readonly Fragment[],
  git: Git,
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
  ];
  return { findings, verified };
}
