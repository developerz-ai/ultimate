// What a pending note looks like: a `### ` heading per kind and its bullets, in a change's own file
// (`changelog-notes.ts`) or under the title of `docs/changelog/unreleased.md`. Any other line is
// refused, never skipped. A heading two changes wrote is one block in the release, and a note a
// release already carries is shipped, not pending: the shared file merges by union.

import { BREAKING_ENTRY, UNRELEASED_PATH } from './changelog-format';
import type { Finding } from './log';

/** The file with nothing pending: what a release leaves behind. */
export const EMPTY_UNRELEASED = '# Unreleased\n';

/** The headings a note goes under, in the order a release file lists them. */
const KINDS: readonly string[] = [
  'Highlights',
  'Added',
  'Changed',
  'Deprecated',
  'Removed',
  'Fixed',
  'Security',
];

const HEADING = /^### (.+)$/;
export const BULLET = /^[-*] \S/;
/** A line of the bullet above it. */
const CONTINUATION = /^\s+\S/;

/** Every line the release would misfile or lose; a missing file reads as one with no title. */
export function pendingFindings(text: string): readonly Finding[] {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== EMPTY_UNRELEASED.trim()) {
    return [
      {
        code: 'X_RELEASE_UNRELEASED_MISSING',
        cause: `${UNRELEASED_PATH} is missing or its first line is not \`# Unreleased\`, so no rule and no release reads the pending notes`,
        fix: 'git log -p -3 -- docs/changelog/unreleased.md   # restore it: "# Unreleased" on line 1, then the notes',
        at: UNRELEASED_PATH,
      },
    ];
  }
  // A recorded exception (`> **Security exception:** …`) stands between the title and the notes.
  return misfiled(UNRELEASED_PATH, ['', ...lines.slice(1)], (line) => line.startsWith('> '));
}

/** Each line of `path` that is no heading of a kind, no bullet under one and no line of a bullet. */
export function misfiled(
  path: string,
  lines: readonly string[],
  mayLead: (line: string) => boolean = () => false,
): readonly Finding[] {
  const wrong: { readonly line: number; readonly said: string }[] = [];
  let under: 'title' | 'heading' | 'bullet' = 'title';
  let heading = 0;
  const bare = (): void => {
    if (under === 'heading') wrong.push({ line: heading, said: 'is a heading with no bullet' });
  };
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue;
    const kind = HEADING.exec(line)?.[1]?.trim();
    if (kind !== undefined) {
      bare();
      [under, heading] = ['heading', index + 1];
      if (KINDS.includes(kind) || BREAKING_ENTRY.test(line)) continue;
      wrong.push({ line: heading, said: `is not one of ${KINDS.join(', ')}` });
    } else if (BULLET.test(line) && under !== 'title') under = 'bullet';
    else if (under === 'title' ? !mayLead(line) : !CONTINUATION.test(line)) {
      wrong.push({ line: index + 1, said: 'is no bullet under a heading, nor a line of one' });
    }
  }
  bare();
  return wrong.map(({ line, said }) => ({
    code: 'X_DOC_CHANGELOG_SECTION_INVALID',
    cause: `${path}:${line} ${said}, so the release would misfile it or lose it`,
    fix: `edit ${path}:${line} — a "### Fixed" (or ${KINDS.filter((one) => one !== 'Fixed').join(', ')}) heading, a blank line, then "- what a user sees", then: bun run changelog-check --json`,
    at: `${path}:${line}`,
  }));
}

/** The bullets the release files hold. Read once for all pending notes: both lists only grow. */
export const shippedBullets = (released: readonly string[]): ReadonlySet<string> =>
  new Set(released.flatMap((one) => one.split('\n').filter((line) => BULLET.test(line))));

/**
 * `text` with each note a release file already holds blanked, line numbers kept, and each heading
 * that leaves empty. A union merge across a release brings shipped notes back, and promoting them
 * would announce them twice.
 */
export function stillPending(text: string, shipped: ReadonlySet<string>): string {
  let dropped = false;
  const lines = text.split('\n').map((line) => {
    if (line.trim() !== '' && !CONTINUATION.test(line)) dropped = shipped.has(line);
    return dropped ? '' : line;
  });
  const said = (from: number): string | undefined =>
    lines.find((line, at) => at > from && line.trim() !== '');
  return lines
    .map((line, at) => (HEADING.test(line) && HEADING.test(said(at) ?? '### end') ? '' : line))
    .join('\n');
}

/** The notes as a release section's body: each heading once, in `KINDS` order, no note dropped. */
export function pendingBody(lines: readonly string[]): string {
  const blocks = new Map<string, string[]>();
  let kind = '';
  let chunk: string[] = [];
  const close = (): void => {
    const text = chunk.join('\n').trim();
    if (text !== '') blocks.set(kind, [...(blocks.get(kind) ?? []), text]);
    chunk = [];
  };
  for (const line of lines) {
    const next = HEADING.exec(line)?.[1]?.trim();
    if (next === undefined) {
      chunk.push(line);
      continue;
    }
    close();
    kind = next;
  }
  close();
  const known = ['', ...KINDS];
  return [...known, ...[...blocks.keys()].filter((one) => !known.includes(one))]
    .flatMap((one) => {
      const text = blocks.get(one)?.join('\n');
      return text === undefined ? [] : [one === '' ? text : `### ${one}\n\n${text}`];
    })
    .join('\n\n');
}
