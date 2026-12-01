// One file per change, under `.changes/`, instead of every pull request editing CHANGELOG.md's
// `[Unreleased]`: two open PRs each adding a line there conflicted, and every merge sent the rest
// back to rebase (#1484). A fragment is the block it would have been — `### Fixed` and its bullets —
// and `foldFragments` puts each under its heading in `[Unreleased]`, so every rule and the release
// read one `[Unreleased]` exactly as before. The release deletes the fragments it promoted.

// why: Bun has no lstat (a symbolic link cannot be told from what it points at), no listing, no
// atomic rename and no delete.
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { stringField } from '@ultimat3/core';
import { CHANGELOG_PATH, isUnreleasedPlaceholder } from './changelog-format';
import type { Finding } from './log';
import { toPosix } from './posix-path';

/** Where a change's note waits for its release. */
export const CHANGES_DIR = '.changes';

/** The headings a fragment may open with, in the order a folded `[Unreleased]` lists them. */
export const FRAGMENT_TYPES = [
  'Highlights',
  'Added',
  'Changed',
  'Deprecated',
  'Removed',
  'Fixed',
  'Security',
] as const;

export type FragmentType = (typeof FRAGMENT_TYPES)[number];

export interface Fragment {
  /** Repo-relative: `.changes/1484-changelog-fragments.md`. */
  readonly path: string;
  readonly text: string;
  /**
   * Why the entry was not read: a symbolic link (at the file or at `.changes/` itself, which could
   * point the read and the release's delete anywhere), or no regular file. Never read, never deleted.
   */
  readonly unreadable?: string;
}

/** A fragment's name: no subdirectory and no leading dot, the same rule the disk read globs by. */
const NAME = /^[^/.][^/]*\.md$/;

/** Whether `path` (repo-relative) is a change's fragment. */
export const isFragment = (path: string): boolean =>
  path.startsWith(`${CHANGES_DIR}/`) && NAME.test(path.slice(CHANGES_DIR.length + 1));

const HEADING = /^### (.+)$/;
/** A bullet, or a line of the bullet above it (indented): nothing else belongs in a fragment. */
const BULLET = /^[-*] \S/;
const CONTINUATION = /^\s+\S/;

type Parsed =
  | { readonly type: FragmentType; readonly body: string }
  | { readonly problem: string; readonly line: number };

/** A fragment's type and body, or why it is not one and the line that says so. */
export function parseFragment(fragment: Fragment): Parsed {
  if (fragment.unreadable !== undefined) return { problem: fragment.unreadable, line: 1 };
  const lines = fragment.text.replace(/\r\n/g, '\n').split('\n');
  const first = lines.findIndex((line) => line.trim() !== '');
  const named = HEADING.exec(lines[first] ?? '')?.[1]?.trim();
  const type = FRAGMENT_TYPES.find((one) => one === named);
  if (type === undefined) {
    return {
      problem: `its first line is not one of ${FRAGMENT_TYPES.map((one) => `\`### ${one}\``).join(', ')}`,
      line: Math.max(1, first + 1),
    };
  }
  let bullets = 0;
  for (let at = first + 1; at < lines.length; at += 1) {
    const line = lines[at] ?? '';
    if (line.trim() === '') continue;
    if (BULLET.test(line)) bullets += 1;
    else if (bullets === 0 || !CONTINUATION.test(line)) {
      return {
        problem: /^#/.test(line)
          ? 'it holds a second heading: one fragment is one block'
          : 'it holds a line that is neither a `- ` bullet nor an indented line of one',
        line: at + 1,
      };
    }
  }
  if (bullets === 0)
    return { problem: 'it holds no `- ` bullet under its heading', line: first + 1 };
  return {
    type,
    body: lines
      .slice(first + 1)
      .join('\n')
      .trim(),
  };
}

/** Natural order of the file names: `.changes/99-a.md` before `.changes/1484-b.md`. */
const byName = (a: Fragment, b: Fragment): number =>
  a.path.localeCompare(b.path, 'en', { numeric: true });

/** Each block of `[Unreleased]`'s body: what precedes the first `### `, then each heading's lines. */
function blocksOf(body: readonly string[]): {
  readonly preamble: string[];
  readonly blocks: Map<string, string[]>;
} {
  const preamble: string[] = [];
  const blocks = new Map<string, string[]>();
  let current: string[] = preamble;
  for (const line of body) {
    const heading = HEADING.exec(line)?.[1]?.trim();
    if (heading === undefined) {
      current.push(line);
      continue;
    }
    current = blocks.get(heading) ?? [];
    blocks.set(heading, current);
  }
  return { preamble, blocks };
}

const trimmed = (lines: readonly string[]): string[] => {
  const text = lines.join('\n').trim();
  return text === '' ? [] : text.split('\n');
};

/**
 * `index` with every well-formed fragment folded into its `[Unreleased]`: each under its own
 * `### <type>`, after what that heading already held, in file-name order; headings in
 * `FRAGMENT_TYPES` order, any other heading the section holds after them as written. No fragment,
 * or no `[Unreleased]` heading to fold into, is `index` byte for byte. A fragment that does not
 * parse is not folded — `fragmentFindings` refuses it, and the release refuses to run over it.
 */
export function foldFragments(index: string, fragments: readonly Fragment[]): string {
  const parsed = [...fragments].sort(byName).flatMap((fragment) => {
    const one = parseFragment(fragment);
    return 'problem' in one ? [] : [one];
  });
  if (parsed.length === 0) return index;
  const lines = index.split('\n');
  const at = lines.findIndex((line) => /^## \[Unreleased\]/i.test(line));
  if (at === -1) return index;
  const next = lines.findIndex((line, i) => i > at && line.startsWith('## '));
  const end = next === -1 ? lines.length : next;
  const { preamble, blocks } = blocksOf(lines.slice(at + 1, end));
  // Each block trimmed once, then appended to: no fragment copies the ones before it.
  const merged = new Map([...blocks].map(([heading, block]) => [heading, trimmed(block)]));
  for (const { type, body } of parsed) {
    const block = merged.get(type) ?? [];
    block.push(...body.split('\n'));
    merged.set(type, block);
  }
  const known: readonly string[] = FRAGMENT_TYPES;
  const order = [
    ...FRAGMENT_TYPES.filter((type) => merged.has(type)),
    ...[...merged.keys()].filter((heading) => !known.includes(heading)),
  ];
  // A placeholder is no entry, and a section with entries no longer says it.
  const intro = trimmed(preamble.filter((line) => !isUnreleasedPlaceholder(line)));
  const section = [
    ...(intro.length === 0 ? [] : ['', ...intro]),
    ...order.flatMap((heading) => ['', `### ${heading}`, '', ...(merged.get(heading) ?? [])]),
    '',
  ];
  return [...lines.slice(0, at + 1), ...section, ...lines.slice(end)].join('\n');
}

/**
 * Every `.changes/*.md` under `root`, in file-name order; none when the directory is absent. A
 * symbolic link — the directory or a file — is returned unread, marked: a tracked link could point
 * the read and the release's delete anywhere on the machine.
 */
export async function readFragments(root: string): Promise<readonly Fragment[]> {
  const dir = `${root}/${CHANGES_DIR}`;
  const entry = lstatSafe(dir);
  if (entry === undefined) return [];
  const refused = refusalOf(entry);
  if (refused !== undefined) return [{ path: CHANGES_DIR, text: '', unreadable: refused }];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return [{ path: CHANGES_DIR, text: '', unreadable: cannotRead(error) }];
  }
  const fragments: Fragment[] = [];
  // A listing, never a glob: a glob skips a link to a file, and that link is what must be refused.
  for (const name of names) {
    const path = `${CHANGES_DIR}/${toPosix(name)}`;
    if (!isFragment(path)) continue;
    const at = lstatSafe(`${root}/${path}`);
    const unreadable = at === undefined ? 'it is gone' : refusalOf(at, 'file');
    if (unreadable !== undefined) {
      fragments.push({ path, text: '', unreadable });
      continue;
    }
    try {
      fragments.push({ path, text: await Bun.file(`${root}/${path}`).text() });
    } catch (error) {
      // A file this user may not read is a finding, never a throw that takes changelog-check down.
      fragments.push({ path, text: '', unreadable: cannotRead(error) });
    }
  }
  return fragments.sort(byName);
}

const cannotRead = (error: unknown): string =>
  `it cannot be read (${stringField(error, 'code') ?? 'unknown error'})`;

/** Why an entry is not read: a link, or not the kind expected (`.changes/` a directory, a note a file). */
function refusalOf(entry: Stats, kind: 'directory' | 'file' = 'directory'): string | undefined {
  if (entry.isSymbolicLink()) {
    return 'it is a symbolic link, which the release would read and delete through';
  }
  const fits = kind === 'directory' ? entry.isDirectory() : entry.isFile();
  return fits ? undefined : `it is not a regular ${kind}`;
}

/** Where the release holds `.changes/` while it removes what it promoted: beside it, by this pid. */
const claimOf = (root: string): string => `${root}/${CHANGES_DIR}.releasing-${String(process.pid)}`;

/**
 * The release's last changelog act: the fragments it promoted are gone with it. `.changes/` is
 * first CLAIMED — renamed, one atomic step, to a name only this run uses — so nothing resolves the
 * path again between a check and a delete: a `.changes` swapped for a link is moved as the link
 * and restored untouched, and an editor saving a note mid-cleanup writes into a fresh `.changes/`
 * this run never deletes from. In the claim, a fragment whose text is still the text promoted is
 * removed; one that differs is kept and named, back in `.changes/`. Nothing here throws: a removal
 * the filesystem refuses is a finding too.
 */
export async function removeFragments(
  root: string,
  fragments: readonly Fragment[],
): Promise<readonly Finding[]> {
  const promoted = fragments.filter((one) => one.unreadable === undefined);
  if (promoted.length === 0) return [];
  const claim = claimOf(root);
  try {
    renameSync(`${root}/${CHANGES_DIR}`, claim);
  } catch (error) {
    return [
      keptFinding(
        CHANGES_DIR,
        `could not be claimed for cleanup (${stringField(error, 'code') ?? 'error'})`,
      ),
    ];
  }
  const claimed = lstatSafe(claim);
  if (claimed === undefined || refusalOf(claimed) !== undefined) {
    renameSync(claim, `${root}/${CHANGES_DIR}`);
    return [keptFinding(CHANGES_DIR, 'is no longer the directory the release read')];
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
      kept.push(
        keptFinding(
          fragment.path,
          `could not be removed (${stringField(error, 'code') ?? 'error'})`,
        ),
      );
      continue;
    }
    if (!same) kept.push(keptFinding(fragment.path, 'changed while the release ran'));
  }
  return [...kept, ...restoreClaim(root, claim)];
}

/** What is left in the claim goes back under `.changes/`, beside anything written there meanwhile. */
function restoreClaim(root: string, claim: string): readonly Finding[] {
  const left = readdirSync(claim);
  if (left.length === 0) {
    rmSync(claim, { recursive: true, force: true });
    return [];
  }
  const dir = `${root}/${CHANGES_DIR}`;
  if (lstatSafe(dir) === undefined) {
    renameSync(claim, dir);
    return [];
  }
  const stranded: Finding[] = [];
  for (const name of left) {
    if (lstatSafe(`${dir}/${name}`) === undefined) renameSync(`${claim}/${name}`, `${dir}/${name}`);
    else
      stranded.push(
        keptFinding(
          `${CHANGES_DIR}/${name}`,
          `was written again during the release; the release's copy is in ${claim}`,
        ),
      );
  }
  if (readdirSync(claim).length === 0) rmSync(claim, { recursive: true, force: true });
  return stranded;
}

const lstatSafe = (path: string): Stats | undefined => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};

const keptFinding = (path: string, why: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause: `${path} ${why}, so it was kept: the release notes hold the text read before it changed`,
  fix: 'git diff -- .changes   # carry the edit into the release file the bump wrote, then delete the fragment',
  at: path,
});

/** `X_CHANGELOG_FRAGMENT_INVALID` for each fragment the fold would skip. */
export function fragmentFindings(fragments: readonly Fragment[]): readonly Finding[] {
  return fragments.flatMap((fragment) => {
    const one = parseFragment(fragment);
    if (!('problem' in one)) return [];
    return [
      {
        code: 'X_CHANGELOG_FRAGMENT_INVALID',
        cause: `${fragment.path} is not a changelog fragment: ${one.problem}, so it would never reach ${CHANGELOG_PATH}'s [Unreleased]`,
        fix: 'bun run changelog-check --json   # then rewrite the fragment `at` names as one heading and its bullets: "### Fixed", a blank line, "- what a user sees"',
        at: `${fragment.path}:${String(one.line)}`,
      },
    ];
  });
}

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

/** `ls-files -z -s` records, `<mode> <id> <stage>\t<path>`: each path's indexed blob id. */
const indexedIds = (output: string): ReadonlyMap<string, string> =>
  new Map(
    output.split('\0').flatMap((record) => {
      const match = /^\d+ ([0-9a-f]+) \d+\t(.+)$/.exec(record);
      return match === null ? [] : [[match[2] ?? '', match[1] ?? ''] as const];
    }),
  );

const refusalFinding = (path: string, cause: string, fix: string): Finding => ({
  code: 'X_CHANGELOG_FRAGMENT_INVALID',
  cause,
  fix,
  at: path,
});

/**
 * What stops a release from promoting `fragments`, all before a file moves: each one the fold
 * cannot read; each one git does not track, or whose bytes are not its indexed blob (an ignored
 * note, or a local edit `assume-unchanged` hides from a clean status, would be published from this
 * machine alone); and a `.changes/` this user could not clean up after the bump. No git is asked,
 * and nothing checked, when there is no fragment.
 */
export async function fragmentRefusals(
  root: string,
  fragments: readonly Fragment[],
  git: Git,
): Promise<readonly Finding[]> {
  const invalid = fragmentFindings(fragments);
  if (fragments.length === 0) return invalid;
  // NUL-delimited and untrimmed: git quotes a path with a non-ASCII byte in its line output.
  const listed = await git(['git', 'ls-files', '-z', '-s', '--', CHANGES_DIR], { cwd: root });
  const indexed = listed.ok ? indexedIds(listed.output) : new Map<string, string>();
  const readable = fragments.filter((one) => one.unreadable === undefined);
  const untracked = readable.filter((one) => !indexed.has(one.path));
  const edited = readable.filter(
    (one) => indexed.has(one.path) && indexed.get(one.path) !== blobId(one.text),
  );
  const writable = [root, `${root}/${CHANGES_DIR}`].every((dir) => {
    try {
      accessSync(dir, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  });
  return [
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
}
