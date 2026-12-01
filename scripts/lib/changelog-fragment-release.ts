// What a release does with `.changes/`, git being the recovery store: before any file moves, each
// fragment must be the blob git indexes for it, and that indexed text is what the release folds;
// after the bump, `git rm` takes what was promoted, refusing a note changed since, so every removed
// note stays recoverable from HEAD. The fragment format and the disk read are `changelog-fragments.ts`.

// why: Bun has no access check.
import { accessSync, constants, lstatSync } from 'node:fs';
import { CHANGES_DIR, errorCode, type Fragment, fragmentFindings } from './changelog-fragments';
import type { Finding } from './log';

/** How a git command is run: `run`'s shape, so the release's scripted runner answers it. */
type Git = (
  command: readonly string[],
  options: { readonly cwd: string; readonly stdin?: Uint8Array },
) => Promise<{ readonly ok: boolean; readonly output: string }>;

/** Git's object id for `bytes` as a blob: what `ls-files -s` names for a committed copy. */
export function blobId(bytes: Uint8Array | string): string {
  const raw = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  const hasher = new Bun.CryptoHasher('sha1');
  hasher.update(`blob ${String(raw.length)}\0`);
  hasher.update(raw);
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
 * The indexed text of the note at `path`, when its bytes on disk are blob `id`: as they are, or
 * after git's clean conversion of those exact bytes (a `text eol=crlf` checkout, any clean filter),
 * whose indexed text is then read back from git. Never the bytes this checkout wrote.
 */
async function indexedText(
  root: string,
  path: string,
  bytes: Uint8Array,
  id: string,
  git: Git,
): Promise<string | undefined> {
  if (blobId(bytes) === id) return new TextDecoder().decode(bytes);
  if ((await cleanId(root, path, bytes, git)) !== id) return undefined;
  // `run` trims the output's end: trailing blank lines, which the fold trims anyway. No replace
  // refs: the text read is the blob the id names, never one a `refs/replace/` entry stands in for.
  const blob = await git(['git', '--no-replace-objects', 'cat-file', 'blob', id], { cwd: root });
  return blob.ok ? blob.output : undefined;
}

/** The blob id git would store for `bytes` at `path`: its clean conversion applied. */
async function cleanId(
  root: string,
  path: string,
  bytes: Uint8Array,
  git: Git,
): Promise<string | undefined> {
  const hashed = await git(['git', 'hash-object', '--stdin', `--path=${path}`], {
    cwd: root,
    stdin: bytes,
  });
  // The id is stdout's one line; a CRLF warning on stderr follows it.
  return hashed.ok ? hashed.output.split('\n')[0]?.trim() : undefined;
}

/** A fragment checked before the bump, with the blob id its promoted text was read from. */
export interface VerifiedFragment extends Fragment {
  readonly id: string;
}

export interface FragmentCheck {
  readonly findings: readonly Finding[];
  /** Each fragment with git's indexed text: what the release folds, never the bytes on disk. */
  readonly verified: readonly VerifiedFragment[];
}

const refused = (path: string, cause: string, fix: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause,
  fix,
  at: path,
});

/**
 * What stops a release from promoting `fragments`, all before a file moves: each one the fold
 * cannot read; each one git does not track, or whose bytes are not its indexed blob (an ignored
 * note, or a local edit `assume-unchanged` hides from a clean status, would be published from this
 * machine alone); each whose indexed text is no fragment (a smudge filter can make a broken blob
 * read well on disk); and a `.changes/` this user could not `git rm` from after the bump. No git is
 * asked when there is no fragment.
 */
export async function fragmentRefusals(
  root: string,
  fragments: readonly Fragment[],
  git: Git,
): Promise<FragmentCheck> {
  if (fragments.length === 0) return { findings: [], verified: [] };
  // NUL-delimited and untrimmed: git quotes a path with a non-ASCII byte in its line output.
  const listed = await git(['git', 'ls-files', '-z', '-s', '--', CHANGES_DIR], { cwd: root });
  const indexed = listed.ok ? indexedIds(listed.output) : new Map<string, string>();
  const findings: Finding[] = [];
  const verified: VerifiedFragment[] = [];
  for (const one of fragments) {
    const id = indexed.get(one.path);
    if (one.unreadable !== undefined || id === undefined) {
      findings.push(...fragmentFindings([one]));
      if (id === undefined && one.unreadable === undefined) findings.push(untracked(one.path));
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await Bun.file(`${root}/${one.path}`).bytes();
    } catch (error) {
      findings.push(...fragmentFindings([{ ...one, unreadable: unreadable(error) }]));
      continue;
    }
    // One note at a time: a clean-filtered checkout asks git twice per note, and a release has a few.
    const text = await indexedText(root, one.path, bytes, id, git);
    if (text === undefined) {
      findings.push(edited(one.path));
      continue;
    }
    // The text promoted is git's, so it is the text that must parse.
    const promoted = { path: one.path, text, id };
    const invalid = fragmentFindings([promoted]);
    if (invalid.length > 0) findings.push(...invalid);
    else verified.push(promoted);
  }
  if (!writable(`${root}/${CHANGES_DIR}`)) findings.push(unwritable());
  const uid = process.getuid?.();
  if (uid !== undefined) {
    for (const one of verified) {
      if (!unlinkable(`${root}/${CHANGES_DIR}`, `${root}/${one.path}`, uid))
        findings.push(stuck(one.path));
    }
  }
  return { findings, verified };
}

const STICKY = 0o1000;

/**
 * Whether `uid` may unlink `file` from `dir`. A sticky directory lets only root, the directory's
 * owner and the file's owner do it, whatever its write bits say; `W_OK` alone answers yes.
 */
export function unlinkable(dir: string, file: string, uid: number): boolean {
  try {
    const held = lstatSync(dir);
    if ((held.mode & STICKY) === 0 || uid === 0 || held.uid === uid) return true;
    return lstatSync(file).uid === uid;
  } catch {
    return false;
  }
}

const unreadable = (error: unknown): string => `it cannot be read (${errorCode(error)})`;

function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const untracked = (path: string): Finding =>
  refused(
    path,
    `${path} is not tracked by git, so the release would publish a note no commit holds and then delete it`,
    'git status --ignored -- .changes   # commit the fragment the cause names, or delete it, then run the release again',
  );

const edited = (path: string): Finding =>
  refused(
    path,
    `${path} on disk is not the blob git holds for it (a local edit, perhaps hidden by assume-unchanged), so the release would publish text no commit holds`,
    'git ls-files -v -- .changes   # lowercase h marks assume-unchanged; commit the edit or restore the file, then run the release again',
  );

const stuck = (path: string): Finding =>
  refused(
    path,
    `${path} sits in a sticky .changes/ and belongs to another user, so the release could not remove it after the bump`,
    'ls -ln .changes   # run the release as the owner of the note or of .changes/, or clear the sticky bit, then run it again',
  );

const unwritable = (): Finding =>
  refused(
    CHANGES_DIR,
    '.changes/ is not writable by this user, so the release could not remove the fragments it promotes',
    'ls -ld .changes   # make it writable for the user running the release, then run it again',
  );

/**
 * The release's last changelog act: `git rm` of each promoted note, staged for the release commit.
 * Git refuses to remove a file whose content differs from its index entry, so a note edited since
 * the check is kept and named; `assume-unchanged` is cleared first, or git would not look, and when
 * that fails nothing is removed. Every note removed stays in HEAD:
 * `git --literal-pathspecs checkout HEAD -- <path>` brings one back, and no note that was kept.
 */
export async function removeFragments(
  root: string,
  promoted: readonly VerifiedFragment[],
  git: Git,
): Promise<readonly Finding[]> {
  if (promoted.length === 0) return [];
  const paths = promoted.map((one) => one.path);
  const cleared = await git(
    ['git', 'update-index', '-q', '--no-assume-unchanged', '--', ...paths],
    {
      cwd: root,
    },
  );
  // Uncleared, git would not look at a hidden edit before removing the note: remove nothing.
  if (!cleared.ok) {
    return paths.map((path) =>
      keptFinding(path, `git update-index refused: ${firstLine(cleared.output)}`),
    );
  }
  const kept: Finding[] = [];
  // One at a time: git refuses a whole `rm` over one changed file, and only that one is kept.
  for (const { path, id } of promoted) {
    // `git rm` trusts its stat cache, and the index may have moved (a branch switch): only the
    // note still indexed AND on disk as the blob the release read is removed.
    const moved = await unlike(root, path, id, git);
    if (moved !== undefined) {
      kept.push(keptFinding(path, moved));
      continue;
    }
    // Literal: a note may be named `*.md`, which as a pathspec would take every other note too.
    const removed = await git(['git', '--literal-pathspecs', 'rm', '-q', '--', path], {
      cwd: root,
    });
    if (!removed.ok)
      kept.push(keptFinding(path, `git rm refused it: ${firstLine(removed.output)}`));
  }
  return kept;
}

/** Why `path` is no longer the blob `id` the release promoted, in the index or on disk. */
async function unlike(
  root: string,
  path: string,
  id: string,
  git: Git,
): Promise<string | undefined> {
  const listed = await git(['git', '--literal-pathspecs', 'ls-files', '-z', '-s', '--', path], {
    cwd: root,
  });
  if (!listed.ok || indexedIds(listed.output).get(path) !== id) {
    return 'the index no longer holds the blob the release promoted';
  }
  let bytes: Uint8Array;
  try {
    bytes = await Bun.file(`${root}/${path}`).bytes();
  } catch (error) {
    return unreadable(error);
  }
  if (blobId(bytes) === id || (await cleanId(root, path, bytes, git)) === id) return undefined;
  return 'the file on disk is no longer the blob the release promoted';
}

const firstLine = (said: string): string => said.trim().split('\n')[0] || 'no reason given';

const keptFinding = (path: string, said: string): Finding =>
  refused(
    path,
    `${path} was kept (${said}), most likely an edit made while the release ran; the release notes hold the text git indexed before it`,
    'git diff -- .changes   # carry the edit into the release file the bump wrote, then git rm the note',
  );
