// One file per change, under `.changes/`, instead of every pull request editing CHANGELOG.md's
// `[Unreleased]`: two open PRs each adding a line there conflicted, and every merge sent the rest
// back to rebase (#1484). A fragment is the block it would have been — `### Fixed` and its bullets —
// and `foldFragments` puts each under its heading in `[Unreleased]`, so every rule and the release
// read one `[Unreleased]` exactly as before. The release deletes the fragments it promoted.

// why: Bun has no lstat (a symbolic link cannot be told from what it points at) and no listing.
import { lstatSync, readdirSync } from 'node:fs';
// why: Bun has no file-delete API.
import { rm } from 'node:fs/promises';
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
  let entry: ReturnType<typeof lstatSync>;
  try {
    entry = lstatSync(dir);
  } catch {
    return [];
  }
  const refused = refusalOf(entry);
  if (refused !== undefined) return [{ path: CHANGES_DIR, text: '', unreadable: refused }];
  const fragments: Fragment[] = [];
  // A listing, never a glob: a glob skips a link to a file, and that link is what must be refused.
  for (const name of readdirSync(dir)) {
    const path = `${CHANGES_DIR}/${toPosix(name)}`;
    if (!isFragment(path)) continue;
    const unreadable = refusalOf(lstatSync(`${root}/${path}`), 'file');
    fragments.push(
      unreadable === undefined
        ? { path, text: await Bun.file(`${root}/${path}`).text() }
        : { path, text: '', unreadable },
    );
  }
  return fragments.sort(byName);
}

/** Why an entry is not read: a link, or not the kind expected (`.changes/` a directory, a note a file). */
function refusalOf(
  entry: ReturnType<typeof lstatSync>,
  kind: 'directory' | 'file' = 'directory',
): string | undefined {
  if (entry.isSymbolicLink()) {
    return 'it is a symbolic link, which the release would read and delete through';
  }
  const fits = kind === 'directory' ? entry.isDirectory() : entry.isFile();
  return fits ? undefined : `it is not a regular ${kind}`;
}

/**
 * The release's last changelog act: the fragments it promoted are gone with it. Each is checked
 * again first — `.changes/` still the directory read, the entry still a file, its text still the
 * text promoted — and one that changed while the release ran is kept, and named: deleting it
 * would lose an edit the release notes never carried.
 */
export async function removeFragments(
  root: string,
  fragments: readonly Fragment[],
): Promise<readonly Finding[]> {
  const kept: Finding[] = [];
  const dir = lstatSafe(`${root}/${CHANGES_DIR}`);
  if (dir === undefined || refusalOf(dir) !== undefined) {
    return fragments.length === 0
      ? []
      : [keptFinding(CHANGES_DIR, 'is no longer the directory the release read')];
  }
  for (const fragment of fragments) {
    if (fragment.unreadable !== undefined) continue;
    const path = `${root}/${fragment.path}`;
    const entry = lstatSafe(path);
    if (entry === undefined) continue;
    if (refusalOf(entry, 'file') !== undefined || (await Bun.file(path).text()) !== fragment.text) {
      kept.push(keptFinding(fragment.path, 'changed while the release ran'));
      continue;
    }
    await rm(path, { force: true });
  }
  return kept;
}

const lstatSafe = (path: string): ReturnType<typeof lstatSync> | undefined => {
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

/**
 * What stops a release from promoting `fragments`: each one the fold cannot read, and each one git
 * does not track — read from disk, it would ship notes no commit holds, then be deleted. No git
 * is asked when there is no fragment.
 */
export async function fragmentRefusals(
  root: string,
  fragments: readonly Fragment[],
  git: Git,
): Promise<readonly Finding[]> {
  const invalid = fragmentFindings(fragments);
  if (fragments.length === 0) return invalid;
  // NUL-delimited and untrimmed: git quotes a path with a non-ASCII byte in its line output.
  const listed = await git(['git', 'ls-files', '-z', '--', CHANGES_DIR], { cwd: root });
  const tracked = new Set(listed.ok ? listed.output.split('\0').filter((one) => one !== '') : []);
  const untracked = fragments.filter(
    (one) => one.unreadable === undefined && !tracked.has(one.path),
  );
  return [
    ...invalid,
    ...untracked.map((one) => ({
      code: 'X_CHANGELOG_FRAGMENT_INVALID',
      cause: `${one.path} is not tracked by git, so the release would publish a note no commit holds and then delete it`,
      fix: 'git status --ignored -- .changes   # commit the fragment the cause names, or delete it, then run the release again',
      at: one.path,
    })),
  ];
}
