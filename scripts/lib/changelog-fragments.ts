// One file per change, under `.changes/`, instead of every pull request editing CHANGELOG.md's
// `[Unreleased]`: two open PRs each adding a line there conflicted, and every merge sent the rest
// back to rebase (#1484). A fragment is the block it would have been — `### Fixed` and its bullets —
// and `foldFragments` puts each under its heading in `[Unreleased]`, so every rule and the release
// read one `[Unreleased]` exactly as before. The release deletes the fragments it promoted.

// why: Bun has no file-delete API.
import { rm } from 'node:fs/promises';
import { CHANGELOG_PATH } from './changelog-format';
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
}

/** Whether `path` (repo-relative) is a change's fragment. */
export const isFragment = (path: string): boolean =>
  new RegExp(`^${RegExp.escape(CHANGES_DIR)}/[^/]+\\.md$`).test(path);

const HEADING = /^### (.+)$/;

/** A fragment's type and body, or why it is not one. */
export function parseFragment(
  fragment: Fragment,
): { readonly type: FragmentType; readonly body: string } | { readonly problem: string } {
  const lines = fragment.text.replace(/\r\n/g, '\n').trim().split('\n');
  const named = HEADING.exec(lines[0] ?? '')?.[1]?.trim();
  const type = FRAGMENT_TYPES.find((one) => one === named);
  if (type === undefined) {
    return {
      problem: `its first line is not one of ${FRAGMENT_TYPES.map((one) => `\`### ${one}\``).join(', ')}`,
    };
  }
  const rest = lines.slice(1);
  if (rest.some((line) => line.startsWith('## ') || HEADING.test(line))) {
    return { problem: 'it holds a second heading: one fragment is one block' };
  }
  const body = rest.join('\n').trim();
  if (!body.split('\n').some((line) => /^[-*] \S/.test(line))) {
    return { problem: 'it holds no `- ` bullet under its heading' };
  }
  return { type, body };
}

/** Natural order of the file names: `.changes/99-a.md` before `.changes/1484-b.md`. */
const byName = (a: Fragment, b: Fragment): number =>
  a.path.localeCompare(b.path, 'en', { numeric: true });

/** Each block of `[Unreleased]`'s body: what precedes the first `### `, then each heading's lines. */
function blocksOf(body: readonly string[]): {
  readonly preamble: readonly string[];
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

const trimmed = (lines: readonly string[]): readonly string[] => {
  const text = lines.join('\n').trim();
  return text === '' ? [] : text.split('\n');
};

/**
 * `index` with every well-formed fragment folded into its `[Unreleased]`: each under its own
 * `### <type>`, after what that heading already held, in file-name order; headings in
 * `FRAGMENT_TYPES` order, any other heading the section holds after them as written. No fragment,
 * or no `[Unreleased]` heading to fold into, is `index` byte for byte.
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
  for (const { type, body } of parsed) {
    blocks.set(type, [...trimmed(blocks.get(type) ?? []), ...body.split('\n')]);
  }
  const known: readonly string[] = FRAGMENT_TYPES;
  const order = [
    ...FRAGMENT_TYPES.filter((type) => blocks.has(type)),
    ...[...blocks.keys()].filter((heading) => !known.includes(heading)),
  ];
  // Placeholder prose ("Nothing yet.") is no entry, and a section with entries no longer says it.
  const intro = trimmed(preamble.filter((line) => line.trim() !== 'Nothing yet.'));
  const section = [
    ...(intro.length === 0 ? [] : ['', ...intro]),
    ...order.flatMap((heading) => [
      '',
      `### ${heading}`,
      '',
      ...trimmed(blocks.get(heading) ?? []),
    ]),
    '',
  ];
  return [...lines.slice(0, at + 1), ...section, ...lines.slice(end)].join('\n');
}

/** Every `.changes/*.md` under `root`, in file-name order; none when the directory is absent. */
export async function readFragments(root: string): Promise<readonly Fragment[]> {
  let names: string[];
  try {
    names = [...new Bun.Glob('*.md').scanSync({ cwd: `${root}/${CHANGES_DIR}` })];
  } catch {
    return [];
  }
  const fragments: Fragment[] = [];
  for (const name of names) {
    const path = `${CHANGES_DIR}/${toPosix(name)}`;
    fragments.push({ path, text: await Bun.file(`${root}/${path}`).text() });
  }
  return fragments.sort(byName);
}

/** The release's last changelog act: the fragments it promoted are gone with it. */
export async function removeFragments(root: string, fragments: readonly Fragment[]): Promise<void> {
  for (const fragment of fragments) await rm(`${root}/${fragment.path}`, { force: true });
}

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
        at: `${fragment.path}:1`,
      },
    ];
  });
}
